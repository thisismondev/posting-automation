"""Unit test untuk penyesuaian batasan Render Free Plan (bandwidth R2-first, optimasi foto, SIGTERM, RAM health)."""

from __future__ import annotations

import json
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any

import httpx
from PIL import Image

from src.job_runner import TelegramHttpClient, optimize_photo_for_delivery
from src.render_server import create_server
from src.video import RenderCancelledError, render_ken_burns_video


class TestRenderFreePlanHardening(unittest.TestCase):
    def test_optimize_photo_resizes_large_photo_and_leaves_small_untouched(self) -> None:
        with tempfile.TemporaryDirectory(prefix="test_opt_") as tmp_str:
            tmp = Path(tmp_str)

            # Foto kecil (800x600) di bawah threshold -> tidak perlu diubah
            small_path = tmp / "small.jpg"
            Image.new("RGB", (800, 600), color=(30, 120, 200)).save(small_path, format="JPEG")
            res_small = optimize_photo_for_delivery(
                small_path,
                tmp,
                enabled=True,
                max_dimension=2048,
                threshold_bytes=1_500_000,
            )
            self.assertEqual(res_small, small_path)

            # Foto besar (3000x2000) -> harus di-resize maks. 2048px
            big_path = tmp / "big.jpg"
            Image.new("RGB", (3000, 2000), color=(200, 80, 40)).save(
                big_path, format="JPEG", quality=95
            )
            res_big = optimize_photo_for_delivery(
                big_path,
                tmp,
                enabled=True,
                max_dimension=2048,
                jpeg_quality=88,
                threshold_bytes=1_500_000,
            )
            self.assertNotEqual(res_big, big_path)
            with Image.open(res_big) as out_img:
                self.assertLessEqual(max(out_img.size), 2048)

            # Jika enabled=False -> selalu kembalikan asli
            res_disabled = optimize_photo_for_delivery(big_path, tmp, enabled=False)
            self.assertEqual(res_disabled, big_path)

    def test_telegram_r2_url_delivery_avoids_multipart_and_falls_back_on_error(self) -> None:
        calls: list[tuple[str, str, bytes]] = []
        fail_url_once = [False]

        def handler(request: httpx.Request) -> httpx.Response:
            method = request.url.path.rsplit("/", 1)[-1]
            ctype = request.headers.get("content-type", "")
            calls.append((method, ctype, request.content))
            if fail_url_once[0] and "application/json" in ctype:
                return httpx.Response(
                    200, json={"ok": False, "description": "Bad Request: failed to get HTTP URL"}
                )
            return httpx.Response(200, json={"ok": True, "result": {"message_id": 123}})

        tg = TelegramHttpClient("test-token")
        tg._client = httpx.Client(transport=httpx.MockTransport(handler))
        tg._action_client = httpx.Client(transport=httpx.MockTransport(handler))

        try:
            with tempfile.TemporaryDirectory(prefix="test_tg_url_") as tmp_str:
                tmp = Path(tmp_str)
                photo_path = tmp / "p1.jpg"
                photo_path.write_bytes(b"\xff\xd8\xff" + b"0" * 1024)
                video_path = tmp / "v1.mp4"
                video_path.write_bytes(b"0" * 2048)

                # 1. Sukses via URL R2 (JSON, bukan multipart!)
                tg.send_photo_or_document(
                    "123",
                    photo_path,
                    "Foto 1",
                    photo_url="https://worker.example/media/j1/p1.jpg?exp=9&sig=x",
                )
                tg.send_video(
                    "123",
                    video_path,
                    "Video 1",
                    video_url="https://worker.example/media/j1/v1.mp4?exp=9&sig=y",
                )
                self.assertEqual(len(calls), 2)
                self.assertIn("application/json", calls[0][1])
                self.assertIn("application/json", calls[1][1])
                self.assertIn("https://worker.example/media/j1/p1.jpg", calls[0][2].decode())
                self.assertIn("https://worker.example/media/j1/v1.mp4", calls[1][2].decode())

                # 2. Jika URL ditolak Telegram -> fallback ke multipart upload lokal
                calls.clear()
                fail_url_once[0] = True
                tg.send_video(
                    "123",
                    video_path,
                    "Video Fallback",
                    video_url="https://worker.example/media/j1/v1.mp4?exp=9&sig=y",
                )
                self.assertEqual(len(calls), 2)
                self.assertIn("application/json", calls[0][1])
                self.assertIn("multipart/form-data", calls[1][1])
        finally:
            tg.close()

    def test_render_ken_burns_video_honors_cancel_event(self) -> None:
        cancel = threading.Event()
        cancel.set()
        with tempfile.TemporaryDirectory(prefix="test_cancel_") as tmp_str:
            tmp = Path(tmp_str)
            with self.assertRaises(RenderCancelledError):
                render_ken_burns_video(
                    "ffmpeg",
                    tmp / "img.jpg",
                    tmp / "audio.mp3",
                    tmp / "out.mp4",
                    cancel_event=cancel,
                )

    def test_render_server_health_telemetry_and_graceful_shutdown_503(self) -> None:
        server, manager = create_server(
            "127.0.0.1",
            0,
            "secret-123",
            job_executor=lambda _job_id: True,
        )
        port = server.server_address[1]
        srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
        srv_thread.start()

        try:
            with httpx.Client(timeout=5.0, trust_env=False) as client:
                health = client.get(f"http://127.0.0.1:{port}/health")
                self.assertEqual(health.status_code, 200)
                body: dict[str, Any] = health.json()
                self.assertTrue(body["ok"])
                self.assertIn("shutting_down", body)
                self.assertFalse(body["shutting_down"])
                self.assertIn("memory_rss_mb", body)

                # Simulasikan SIGTERM (begin_shutdown) -> cancel_event aktif & POST /render ditolak 503
                manager.begin_shutdown()
                self.assertTrue(manager.cancel_event.is_set())

                rej = client.post(
                    f"http://127.0.0.1:{port}/render",
                    headers={"X-Callback-Secret": "secret-123"},
                    json={"job_id": "11111111-1111-1111-1111-111111111111"},
                )
                self.assertEqual(rej.status_code, 503)
                self.assertEqual(rej.json()["error"], "Renderer is shutting down")
        finally:
            server.shutdown()
            server.server_close()
            manager.shutdown(timeout=2.0)
            srv_thread.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main()
