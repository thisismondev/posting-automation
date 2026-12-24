"""Runner eksekusi job render: ambil job dari Worker, render, kirim ke Telegram, lalu callback."""

from __future__ import annotations

import html
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from src.config import (
    VIDEO_DURATION,
    VIDEO_HEIGHT,
    VIDEO_WIDTH,
    format_duration,
    format_size,
)
from src.pipeline import GenerateResult, generate_assets

TELEGRAM_PHOTO_MAX_BYTES = int(9.5 * 1024 * 1024)
TELEGRAM_API_BASE = "https://api.telegram.org"

START_AGAIN_MARKUP: dict[str, Any] = {
    "inline_keyboard": [
        [{"text": "🚀 Start Lagi", "callback_data": "start_render_flow"}],
    ],
}


class JobAlreadyClaimedError(Exception):
    """Job sudah diklaim oleh worker lain (HTTP 409)."""


@dataclass(frozen=True)
class JobPayload:
    job_id: str
    chat_id: str
    status_message_id: int | None
    drive_url: str
    hashtag: str


class TelegramHttpClient:
    """Klien HTTP ringan ke Telegram Bot API khusus untuk mesin render."""

    def __init__(self, token: str) -> None:
        self._base = f"{TELEGRAM_API_BASE}/bot{token}"
        self._client = httpx.Client(timeout=httpx.Timeout(180.0, connect=30.0))

    def close(self) -> None:
        self._client.close()

    def _post_json(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
        resp = self._client.post(f"{self._base}/{method}", json=payload)
        resp.raise_for_status()
        data = resp.json()
        if not data.get("ok"):
            raise RuntimeError(
                f"Telegram API {method} gagal: {data.get('description', 'unknown error')}"
            )
        return data

    def send_message(
        self,
        chat_id: str,
        text: str,
        parse_mode: str | None = None,
        reply_markup: dict[str, Any] | None = None,
    ) -> int | None:
        payload: dict[str, Any] = {"chat_id": chat_id, "text": text}
        if parse_mode:
            payload["parse_mode"] = parse_mode
        if reply_markup is not None:
            payload["reply_markup"] = reply_markup
        data = self._post_json("sendMessage", payload)
        result = data.get("result")
        if isinstance(result, dict) and isinstance(result.get("message_id"), int):
            return result["message_id"]
        return None

    def safe_edit_message(
        self,
        chat_id: str,
        message_id: int | None,
        text: str,
        parse_mode: str | None = None,
        reply_markup: dict[str, Any] | None = None,
    ) -> bool:
        if not message_id:
            return False
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "message_id": message_id,
            "text": text,
        }
        if parse_mode:
            payload["parse_mode"] = parse_mode
        if reply_markup is not None:
            payload["reply_markup"] = reply_markup
        try:
            self._post_json("editMessageText", payload)
            return True
        except Exception:
            return False

    def safe_chat_action(self, chat_id: str, action: str) -> None:
        try:
            self._post_json("sendChatAction", {"chat_id": chat_id, "action": action})
        except Exception:
            pass

    def send_photo_or_document(self, chat_id: str, photo_path: Path, caption: str) -> None:
        if photo_path.stat().st_size <= TELEGRAM_PHOTO_MAX_BYTES:
            try:
                with photo_path.open("rb") as fh:
                    resp = self._client.post(
                        f"{self._base}/sendPhoto",
                        data={"chat_id": chat_id, "caption": caption},
                        files={"photo": (photo_path.name, fh)},
                    )
                resp.raise_for_status()
                if resp.json().get("ok"):
                    return
            except Exception:
                pass

        with photo_path.open("rb") as fh:
            resp = self._client.post(
                f"{self._base}/sendDocument",
                data={"chat_id": chat_id, "caption": f"{caption} (file asli)"},
                files={"document": (photo_path.name, fh)},
            )
        resp.raise_for_status()
        data = resp.json()
        if not data.get("ok"):
            raise RuntimeError(
                f"Gagal mengirim foto/dokumen {photo_path.name}: {data.get('description')}"
            )

    def send_video(self, chat_id: str, video_path: Path, caption: str) -> None:
        with video_path.open("rb") as fh:
            resp = self._client.post(
                f"{self._base}/sendVideo",
                data={
                    "chat_id": chat_id,
                    "caption": caption,
                    "width": str(VIDEO_WIDTH),
                    "height": str(VIDEO_HEIGHT),
                    "duration": str(VIDEO_DURATION),
                    "supports_streaming": "true",
                },
                files={"video": (video_path.name, fh, "video/mp4")},
            )
        resp.raise_for_status()
        data = resp.json()
        if not data.get("ok"):
            raise RuntimeError(f"Gagal mengirim video {video_path.name}: {data.get('description')}")


def fetch_job_payload(worker_base_url: str, callback_secret: str, job_id: str) -> JobPayload:
    url = f"{worker_base_url.rstrip('/')}/internal/jobs/{job_id}"
    with httpx.Client(timeout=30.0) as client:
        resp = client.get(url, headers={"X-Callback-Secret": callback_secret})
        if resp.status_code == 409:
            raise JobAlreadyClaimedError(f"Job {job_id} sudah diklaim atau selesai.")
        resp.raise_for_status()
        data = resp.json()

    status_msg_raw = data.get("status_message_id")
    status_message_id = int(status_msg_raw) if status_msg_raw is not None else None

    return JobPayload(
        job_id=str(data["id"]),
        chat_id=str(data["chat_id"]),
        status_message_id=status_message_id,
        drive_url=str(data["drive_url"]),
        hashtag=str(data["hashtag"]),
    )


def post_job_callback(
    worker_base_url: str,
    callback_secret: str,
    payload: dict[str, Any],
) -> None:
    url = f"{worker_base_url.rstrip('/')}/internal/job-callback"
    with httpx.Client(timeout=30.0) as client:
        resp = client.post(
            url,
            headers={"X-Callback-Secret": callback_secret},
            json=payload,
        )
        resp.raise_for_status()


def notify_renderer_ready(worker_base_url: str, callback_secret: str) -> int:
    """Beritahu Cloudflare Worker bahwa mesin Render selesai boot agar user WAKING_RENDER lanjut."""
    url = f"{worker_base_url.rstrip('/')}/internal/renderer-ready"
    with httpx.Client(timeout=20.0) as client:
        resp = client.post(url, headers={"X-Callback-Secret": callback_secret}, json={})
        resp.raise_for_status()
        data = resp.json()
        promoted = data.get("promoted", 0)
        return int(promoted) if isinstance(promoted, int) else 0


def fetch_pending_job_ids(worker_base_url: str, callback_secret: str) -> list[str]:
    """Ambil daftar job_id yang masih berstatus queued saat startup sweep Render."""
    url = f"{worker_base_url.rstrip('/')}/internal/jobs/pending"
    with httpx.Client(timeout=20.0) as client:
        resp = client.get(url, headers={"X-Callback-Secret": callback_secret})
        resp.raise_for_status()
        data = resp.json()
        raw_ids = data.get("job_ids", [])
        if not isinstance(raw_ids, list):
            return []
        return [str(item) for item in raw_ids if isinstance(item, str) and item.strip()]


def deliver_result_to_telegram(
    tg: TelegramHttpClient,
    job: JobPayload,
    result: GenerateResult,
) -> list[dict[str, str]]:
    tg.safe_edit_message(
        job.chat_id,
        job.status_message_id,
        "📤 Render selesai! Mengirim foto, video, dan hashtag ke Telegram...",
    )

    total_photos = len(result.photos)
    for idx, photo_path in enumerate(result.photos, start=1):
        tg.safe_chat_action(job.chat_id, "upload_photo")
        tg.send_photo_or_document(
            job.chat_id,
            photo_path,
            caption=f"Foto {idx}/{total_photos} ({photo_path.name})",
        )

    total_videos = len(result.videos)
    for idx, (video_path, _audio_name) in enumerate(result.videos, start=1):
        tg.safe_chat_action(job.chat_id, "upload_video")
        tg.send_video(
            job.chat_id,
            video_path,
            caption=f"Video {idx}/{total_videos} ({video_path.name})",
        )

    # Pesan hashtag terpisah (tap-to-copy di HP)
    tg.send_message(
        job.chat_id,
        f"<code>{html.escape(result.hashtag)}</code>",
        parse_mode="HTML",
    )

    files_meta = [{"name": p.name, "size": format_size(p)} for p in result.saved_files]
    file_lines = "\n".join(f"• {item['name']} ({item['size']})" for item in files_meta)
    summary_text = (
        f"✅ <b>Selesai!</b>\n"
        f"Waktu generate: <b>{format_duration(result.elapsed_seconds)}</b> "
        f"(selesai {result.finished_at})\n\n"
        f"<b>File hasil render:</b>\n"
        f"{html.escape(file_lines)}\n\n"
        f"<i>Tekan tombol di bawah untuk membuat konten berikutnya.</i>"
    )
    tg.send_message(
        job.chat_id,
        summary_text,
        parse_mode="HTML",
        reply_markup=START_AGAIN_MARKUP,
    )
    tg.safe_edit_message(
        job.chat_id,
        job.status_message_id,
        "✅ Proses generate & pengiriman selesai.",
    )
    return files_meta


def run_job_by_id(
    job_id: str,
    bot_token: str,
    worker_base_url: str,
    callback_secret: str,
) -> bool:
    """Jalankan satu job penuh dari klaim hingga callback. Return True jika sukses/skip."""
    print(f"[job_runner] Mengklaim detail job {job_id} dari Worker...", flush=True)
    tg = TelegramHttpClient(bot_token)
    job: JobPayload | None = None

    try:
        try:
            job = fetch_job_payload(worker_base_url, callback_secret, job_id)
        except JobAlreadyClaimedError:
            print(f"[job_runner] Job {job_id} sudah diklaim/diproses sebelumnya, dilewati.", flush=True)
            return True

        tg.safe_edit_message(
            job.chat_id,
            job.status_message_id,
            "⚙️ Mesin render aktif! Memulai proses generate...",
        )

        last_sent = {"text": "", "at": 0.0}

        def on_progress(step_text: str) -> None:
            cleaned = step_text.strip()
            print(f"[job_runner] {cleaned}", flush=True)
            formatted = f"⏳ {cleaned}"
            now = time.monotonic()
            if formatted == last_sent["text"] or (now - last_sent["at"] < 1.2):
                return
            last_sent["text"] = formatted
            last_sent["at"] = now
            if job is not None:
                tg.safe_edit_message(job.chat_id, job.status_message_id, formatted)

        with tempfile.TemporaryDirectory(prefix="posting_misi_job_") as job_tmp:
            result = generate_assets(
                job.drive_url,
                job.hashtag,
                on_progress=on_progress,
                output_dir=Path(job_tmp),
            )
            files_meta = deliver_result_to_telegram(tg, job, result)

        post_job_callback(
            worker_base_url,
            callback_secret,
            {
                "job_id": job.job_id,
                "status": "completed",
                "elapsed_seconds": round(result.elapsed_seconds, 2),
                "finished_at": result.finished_at,
                "files": files_meta,
                "telegram_notified": True,
            },
        )
        print(f"[job_runner] Job {job.job_id} selesai dengan sukses.", flush=True)
        return True

    except Exception as exc:
        err_msg = str(exc) or exc.__class__.__name__
        safe_log_msg = err_msg
        if job is not None and job.drive_url:
            safe_log_msg = safe_log_msg.replace(job.drive_url, "<redacted-drive-url>")
        print(
            f"[job_runner] GAGAL memproses job {job_id}: {safe_log_msg}",
            file=sys.stderr,
            flush=True,
        )

        telegram_notified = False
        if job is not None:
            err_text = (
                f"❌ <b>Gagal memproses konten:</b>\n"
                f"{html.escape(err_msg[:3200])}\n\n"
                f"<i>Silakan periksa kembali link folder Google Drive lalu tekan tombol di bawah.</i>"
            )
            edited = tg.safe_edit_message(
                job.chat_id,
                job.status_message_id,
                err_text,
                parse_mode="HTML",
                reply_markup=START_AGAIN_MARKUP,
            )
            if edited:
                telegram_notified = True
            else:
                try:
                    tg.send_message(
                        job.chat_id,
                        err_text,
                        parse_mode="HTML",
                        reply_markup=START_AGAIN_MARKUP,
                    )
                    telegram_notified = True
                except Exception as tg_exc:
                    print(
                        f"[job_runner] Peringatan: gagal kirim error ke Telegram: {tg_exc}",
                        file=sys.stderr,
                        flush=True,
                    )

        try:
            post_job_callback(
                worker_base_url,
                callback_secret,
                {
                    "job_id": job_id,
                    "status": "failed",
                    "error_message": safe_log_msg[:1000],
                    "telegram_notified": telegram_notified,
                },
            )
        except Exception as cb_exc:
            print(
                f"[job_runner] Peringatan: gagal kirim callback error: {cb_exc}",
                file=sys.stderr,
                flush=True,
            )

        return False
    finally:
        tg.close()
