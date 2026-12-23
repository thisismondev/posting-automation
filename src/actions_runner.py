"""Runner non-interaktif untuk GitHub Actions: ambil job dari Worker, render, kirim ke Telegram, lalu callback."""

from __future__ import annotations

import html
import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import httpx

from src.config import (
    VIDEO_DURATION,
    VIDEO_HEIGHT,
    VIDEO_WIDTH,
    configure_console,
    format_duration,
    format_size,
)
from src.pipeline import GenerateResult, generate_assets

TELEGRAM_PHOTO_MAX_BYTES = int(9.5 * 1024 * 1024)
TELEGRAM_API_BASE = "https://api.telegram.org"


@dataclass(frozen=True)
class JobPayload:
    job_id: str
    chat_id: str
    status_message_id: int | None
    drive_url: str
    hashtag: str


def require_env(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise RuntimeError(f"Environment variable wajib '{name}' belum diatur.")
    return value


class TelegramHttpClient:
    """Klien HTTP ringan ke Telegram Bot API khusus untuk runner GitHub Actions."""

    def __init__(self, token: str) -> None:
        self._base = f"{TELEGRAM_API_BASE}/bot{token}"
        self._client = httpx.Client(timeout=httpx.Timeout(180.0, connect=30.0))

    def close(self) -> None:
        self._client.close()

    def _post_json(self, method: str, payload: dict[str, object]) -> dict[str, object]:
        resp = self._client.post(f"{self._base}/{method}", json=payload)
        resp.raise_for_status()
        data = resp.json()
        if not data.get("ok"):
            raise RuntimeError(f"Telegram API {method} gagal: {data.get('description', 'unknown error')}")
        return data

    def send_message(self, chat_id: str, text: str, parse_mode: str | None = None) -> int | None:
        payload: dict[str, object] = {"chat_id": chat_id, "text": text}
        if parse_mode:
            payload["parse_mode"] = parse_mode
        data = self._post_json("sendMessage", payload)
        result = data.get("result")
        if isinstance(result, dict) and isinstance(result.get("message_id"), int):
            return result["message_id"]
        return None

    def safe_edit_message(self, chat_id: str, message_id: int | None, text: str) -> None:
        if not message_id:
            return
        try:
            self._post_json(
                "editMessageText",
                {"chat_id": chat_id, "message_id": message_id, "text": text},
            )
        except Exception:
            pass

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
            raise RuntimeError(f"Gagal mengirim foto/dokumen {photo_path.name}: {data.get('description')}")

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
    payload: dict[str, object],
) -> None:
    url = f"{worker_base_url.rstrip('/')}/internal/job-callback"
    with httpx.Client(timeout=30.0) as client:
        resp = client.post(
            url,
            headers={"X-Callback-Secret": callback_secret},
            json=payload,
        )
        resp.raise_for_status()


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
        f"{html.escape(file_lines)}"
    )
    tg.send_message(job.chat_id, summary_text, parse_mode="HTML")
    tg.safe_edit_message(
        job.chat_id,
        job.status_message_id,
        "✅ Proses generate & pengiriman selesai.",
    )
    return files_meta


def main() -> int:
    configure_console()

    job_id = require_env("JOB_ID")
    bot_token = require_env("TELEGRAM_BOT_TOKEN")
    worker_base_url = require_env("WORKER_BASE_URL")
    callback_secret = require_env("WORKER_CALLBACK_SECRET")

    print(f"[actions_runner] Mengambil detail job {job_id} dari Worker...")
    tg = TelegramHttpClient(bot_token)
    job: JobPayload | None = None

    try:
        job = fetch_job_payload(worker_base_url, callback_secret, job_id)
        tg.safe_edit_message(
            job.chat_id,
            job.status_message_id,
            "⚙️ Mesin render GitHub Actions aktif! Memulai proses generate...",
        )

        last_sent = {"text": "", "at": 0.0}

        def on_progress(step_text: str) -> None:
            cleaned = step_text.strip()
            # Log generik saja ke stdout publik Actions (tanpa URL/Chat ID/Hashtag)
            print(f"[actions_runner] {cleaned}", flush=True)
            formatted = f"⏳ {cleaned}"
            now = time.monotonic()
            if formatted == last_sent["text"] or (now - last_sent["at"] < 1.2):
                return
            last_sent["text"] = formatted
            last_sent["at"] = now
            if job is not None:
                tg.safe_edit_message(job.chat_id, job.status_message_id, formatted)

        result = generate_assets(job.drive_url, job.hashtag, on_progress=on_progress)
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
            },
        )
        print(f"[actions_runner] Job {job.job_id} selesai dengan sukses.", flush=True)
        return 0

    except Exception as exc:
        err_msg = str(exc) or exc.__class__.__name__
        # Hindari membocorkan URL sensitif di log publik Actions
        safe_log_msg = err_msg
        if job is not None and job.drive_url:
            safe_log_msg = safe_log_msg.replace(job.drive_url, "<redacted-drive-url>")
        print(f"[actions_runner] GAGAL memproses job {job_id}: {safe_log_msg}", file=sys.stderr, flush=True)

        if job is not None:
            tg.safe_edit_message(
                job.chat_id,
                job.status_message_id,
                f"❌ Gagal memproses konten:\n{err_msg[:3500]}",
            )

        try:
            post_job_callback(
                worker_base_url,
                callback_secret,
                {
                    "job_id": job_id,
                    "status": "failed",
                    "error_message": safe_log_msg[:1000],
                },
            )
        except Exception as cb_exc:
            print(f"[actions_runner] Peringatan: gagal kirim callback error: {cb_exc}", file=sys.stderr, flush=True)

        return 1
    finally:
        tg.close()


if __name__ == "__main__":
    raise SystemExit(main())
