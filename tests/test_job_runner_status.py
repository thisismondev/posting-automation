"""Unit test untuk Fase 1 Live Status Card, ChatActionHeartbeat, dan TelegramHttpClient di job_runner."""

from __future__ import annotations

import json
import threading
import time
import unittest
from typing import Any

import httpx

from src.job_runner import (
    TELEGRAM_COPY_TEXT_MAX_LEN,
    ChatActionHeartbeat,
    RenderStatusTracker,
    TelegramHttpClient,
    build_publish_reply_markup,
    format_mm_ss,
)


class _FakeTgClient:
    def __init__(self) -> None:
        self.sent: list[tuple[str, str, dict[str, Any]]] = []
        self.edited: list[tuple[str, int | None, str, dict[str, Any]]] = []
        self.deleted: list[tuple[str, int | None]] = []
        self._next_id = 500

    def send_message(
        self,
        chat_id: str,
        text: str,
        parse_mode: str | None = None,
        reply_markup: dict[str, Any] | None = None,
        disable_web_page_preview: bool = False,
    ) -> int:
        self._next_id += 1
        self.sent.append(
            (
                chat_id,
                text,
                {
                    "parse_mode": parse_mode,
                    "reply_markup": reply_markup,
                    "disable_web_page_preview": disable_web_page_preview,
                },
            )
        )
        return self._next_id

    def safe_edit_message(
        self,
        chat_id: str,
        message_id: int | None,
        text: str,
        parse_mode: str | None = None,
        reply_markup: dict[str, Any] | None = None,
        disable_web_page_preview: bool = False,
    ) -> bool:
        if not message_id:
            return False
        self.edited.append(
            (
                chat_id,
                message_id,
                text,
                {
                    "parse_mode": parse_mode,
                    "reply_markup": reply_markup,
                    "disable_web_page_preview": disable_web_page_preview,
                },
            )
        )
        return True

    def safe_delete_message(self, chat_id: str, message_id: int | None) -> bool:
        if not message_id:
            return False
        self.deleted.append((chat_id, message_id))
        return True


class TestJobRunnerStatusFase1(unittest.TestCase):
    def test_format_mm_ss(self) -> None:
        self.assertEqual(format_mm_ss(0), "00:00")
        self.assertEqual(format_mm_ss(7), "00:07")
        self.assertEqual(format_mm_ss(75.9), "01:15")
        self.assertEqual(format_mm_ss(-5), "00:00")

    def test_build_publish_reply_markup_copy_text_and_styles(self) -> None:
        markup = build_publish_reply_markup("job-abc", "#JagaIndonesia #PostingMisi")
        rows = markup["inline_keyboard"]
        self.assertEqual(
            rows[0][0],
            {
                "text": "📋 Salin Hashtag",
                "copy_text": {"text": "#JagaIndonesia #PostingMisi"},
            },
        )
        self.assertEqual(rows[1][0]["style"], "primary")
        self.assertEqual(rows[-1][0]["style"], "success")
        self.assertIn("pub:job-abc:tiktok", json.dumps(markup))

        # Hashtag terlalu panjang (>256 karakter) tidak boleh menyertakan tombol copy_text
        long_tag = "#" + ("a" * TELEGRAM_COPY_TEXT_MAX_LEN)
        markup_long = build_publish_reply_markup("job-abc", long_tag)
        self.assertNotIn("copy_text", json.dumps(markup_long))

    def test_render_status_tracker_checklist_dedup_reposition_and_cleanup(self) -> None:
        fake_tg = _FakeTgClient()
        now = [100.0]
        tracker = RenderStatusTracker(
            tg_client=fake_tg,
            chat_id="1257385840",
            initial_message_id=10,
            total_videos=2,
            min_edit_interval=2.5,
            clock_fn=lambda: now[0],
        )

        # Update drive active -> edit message 10
        tracker.update_stage("drive", "active", "Mengunduh foto...")
        self.assertEqual(tracker.active_stage_title, "Google Drive")
        self.assertEqual(len(fake_tg.edited), 1)
        self.assertIn("⏳ <b>1. Google Drive</b> — Mengunduh foto...", fake_tg.edited[0][2])

        # Sync ulang dengan waktu sama -> dedup (tidak mengirim edit duplikat)
        self.assertFalse(tracker.sync(force=True))
        self.assertEqual(len(fake_tg.edited), 1)

        # Maju 12 detik -> timer berubah menjadi (00:12), sync berhasil
        now[0] = 112.0
        self.assertTrue(tracker.sync(force=False))
        self.assertEqual(len(fake_tg.edited), 2)
        self.assertIn("<code>(00:12)</code>", fake_tg.edited[1][2])

        # Reposition -> hapus message 10 dan kirim baru di bawah media (501)
        tracker.update_stage("photos", "done", "2/2 foto terkirim", force_sync=False)
        tracker.reposition()
        self.assertEqual(fake_tg.deleted, [("1257385840", 10)])
        self.assertEqual(tracker.current_message_id, 501)
        self.assertEqual(len(fake_tg.sent), 1)
        self.assertIn("✅ <b>2. Kirim Foto &amp; Staging</b> — 2/2 foto terkirim", fake_tg.sent[0][1])

        # Cleanup -> hapus kartu sementara (501)
        tracker.cleanup()
        self.assertEqual(fake_tg.deleted[-1], ("1257385840", 501))
        self.assertIsNone(tracker.current_message_id)

    def test_chat_action_heartbeat_sends_initial_and_switches_action(self) -> None:
        received: list[str] = []
        event = threading.Event()

        def fake_send(action: str) -> None:
            received.append(action)
            if len(received) >= 2:
                event.set()

        hb = ChatActionHeartbeat(fake_send, interval_seconds=1.0)
        try:
            hb.start("typing")
            time.sleep(0.1)
            hb.set_action("upload_video")
            self.assertTrue(event.wait(timeout=2.0))
        finally:
            hb.stop()

        self.assertIn("typing", received)
        self.assertIn("upload_video", received)

    def test_telegram_http_client_uses_link_preview_options_and_handles_not_modified(self) -> None:
        calls: list[tuple[str, dict[str, Any]]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            method = request.url.path.rsplit("/", 1)[-1]
            payload = json.loads(request.content.decode("utf-8"))
            calls.append((method, payload))
            if method == "sendMessage":
                return httpx.Response(200, json={"ok": True, "result": {"message_id": 77}})
            if method == "editMessageText":
                return httpx.Response(
                    200,
                    json={"ok": False, "description": "Bad Request: message is not modified"},
                )
            if method == "deleteMessage":
                return httpx.Response(200, json={"ok": True, "result": True})
            return httpx.Response(404, json={"ok": False})

        tg = TelegramHttpClient("test-token")
        tg._client = httpx.Client(transport=httpx.MockTransport(handler))
        tg._action_client = httpx.Client(transport=httpx.MockTransport(handler))
        try:
            msg_id = tg.send_message(
                "123",
                "Halo",
                parse_mode="HTML",
                disable_web_page_preview=True,
            )
            self.assertEqual(msg_id, 77)
            self.assertEqual(calls[0][0], "sendMessage")
            self.assertEqual(calls[0][1]["link_preview_options"], {"is_disabled": True})
            self.assertNotIn("disable_web_page_preview", calls[0][1])

            # "message is not modified" dianggap sukses (True)
            self.assertTrue(tg.safe_edit_message("123", 77, "Halo", parse_mode="HTML"))
            self.assertTrue(tg.safe_delete_message("123", 77))
        finally:
            tg.close()


if __name__ == "__main__":
    unittest.main()
