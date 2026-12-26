"""Runner eksekusi job render: ambil job dari Worker, kirim bertahap (foto -> video 1 -> video 2), lalu callback."""

from __future__ import annotations

import gc
import html
import random
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from src.config import (
    MAX_VIDEOS,
    VIDEO_DURATION,
    VIDEO_HEIGHT,
    VIDEO_WIDTH,
    format_duration,
    format_size,
    format_timestamp,
)
from src.drive import download_and_select_photos, validate_drive_url, validate_hashtag
from src.pipeline import check_prerequisites
from src.video import render_ken_burns_video

try:
    from PIL import Image, ImageOps
except ImportError:
    Image = None  # type: ignore[assignment]
    ImageOps = None  # type: ignore[assignment]

TELEGRAM_PHOTO_MAX_BYTES = int(9.5 * 1024 * 1024)
TELEGRAM_API_BASE = "https://api.telegram.org"
UPLOAD_MAX_ATTEMPTS = 3

START_AGAIN_MARKUP: dict[str, Any] = {
    "inline_keyboard": [
        [{"text": "🚀 Start Lagi", "callback_data": "start_render_flow"}],
    ],
}


def build_publish_reply_markup(job_id: str) -> dict[str, Any]:
    """Tombol konfirmasi Publish ke Meta di bawah ringkasan hasil render."""
    return {
        "inline_keyboard": [
            [{"text": "📤 Publish Semua (FB + IG + Threads)", "callback_data": f"pub:{job_id}:all"}],
            [
                {"text": "📘 FB Page", "callback_data": f"pub:{job_id}:facebook_page"},
                {"text": "📸 Instagram", "callback_data": f"pub:{job_id}:instagram"},
                {"text": "🧵 Threads", "callback_data": f"pub:{job_id}:threads"},
            ],
            [{"text": "🚀 Start Lagi", "callback_data": "start_render_flow"}],
        ],
    }


def _infer_content_type(file_path: Path) -> str:
    suffix = file_path.suffix.lower()
    if suffix == ".mp4":
        return "video/mp4"
    if suffix == ".png":
        return "image/png"
    return "image/jpeg"


def upload_media_to_worker_r2(
    worker_base_url: str,
    callback_secret: str,
    job_id: str,
    file_path: Path,
) -> dict[str, Any] | None:
    """Unggah file media sementara ke Worker -> Cloudflare R2 secara streaming (hemat RAM)."""
    content_type = _infer_content_type(file_path)
    file_size = file_path.stat().st_size
    url = f"{worker_base_url.rstrip('/')}/internal/media/{job_id}/{file_path.name}"

    def _iter_chunks(path: Path, chunk_size: int = 256 * 1024):
        with path.open("rb") as fh:
            while True:
                chunk = fh.read(chunk_size)
                if not chunk:
                    break
                yield chunk

    for attempt in range(1, UPLOAD_MAX_ATTEMPTS + 1):
        try:
            with httpx.Client(timeout=httpx.Timeout(120.0, connect=30.0)) as client:
                resp = client.put(
                    url,
                    headers={
                        "X-Callback-Secret": callback_secret,
                        "Content-Type": content_type,
                        "Content-Length": str(file_size),
                    },
                    content=_iter_chunks(file_path),
                )
            if resp.status_code == 503:
                print(
                    f"[job_runner] Info: R2 belum dikonfigurasi di Worker, lewati staging {file_path.name}.",
                    flush=True,
                )
                return None
            resp.raise_for_status()
            data = resp.json()
            if data.get("ok") and data.get("r2_key"):
                return {
                    "name": file_path.name,
                    "r2_key": str(data["r2_key"]),
                    "content_type": str(data.get("content_type") or content_type),
                    "size_bytes": int(data.get("size_bytes") or file_size),
                }
        except Exception as exc:
            if attempt < UPLOAD_MAX_ATTEMPTS:
                print(
                    f"[job_runner] Retry {attempt}/{UPLOAD_MAX_ATTEMPTS - 1} staging R2 {file_path.name}: {exc}",
                    flush=True,
                )
                time.sleep(1.5 * attempt)
            else:
                print(
                    f"[job_runner] Peringatan: gagal staging R2 untuk {file_path.name}: {exc}",
                    file=sys.stderr,
                    flush=True,
                )
    return None


class JobAlreadyClaimedError(Exception):
    """Job sudah diklaim oleh worker lain (HTTP 409)."""


@dataclass(frozen=True)
class JobPayload:
    job_id: str
    chat_id: str
    status_message_id: int | None
    drive_url: str
    hashtag: str


def make_video_thumbnail(image_path: Path, work_dir: Path) -> Path | None:
    """Buat thumbnail JPEG vertikal <= 320px (< 200 KB) untuk preview sendVideo Telegram."""
    if Image is None or ImageOps is None:
        return None
    try:
        with Image.open(image_path) as raw_img:
            oriented = ImageOps.exif_transpose(raw_img).convert("RGB")
        thumb = ImageOps.fit(oriented, (180, 320), method=Image.Resampling.BILINEAR)
        out_path = work_dir / f"{image_path.stem}_thumb.jpg"
        thumb.save(out_path, format="JPEG", quality=80)
        del oriented, thumb
        gc.collect()
        return out_path
    except Exception:
        return None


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
        last_exc: Exception | None = None
        for attempt in range(1, UPLOAD_MAX_ATTEMPTS + 1):
            try:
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
                return
            except Exception as exc:
                last_exc = exc
                if attempt < UPLOAD_MAX_ATTEMPTS:
                    print(
                        f"[job_runner] Retry {attempt}/{UPLOAD_MAX_ATTEMPTS - 1} kirim foto {photo_path.name}: {exc}",
                        flush=True,
                    )
                    time.sleep(2.0 * attempt)

        raise RuntimeError(f"Gagal mengirim foto {photo_path.name}: {last_exc}")

    def send_video(
        self,
        chat_id: str,
        video_path: Path,
        caption: str,
        thumbnail_path: Path | None = None,
    ) -> None:
        last_exc: Exception | None = None
        for attempt in range(1, UPLOAD_MAX_ATTEMPTS + 1):
            try:
                with video_path.open("rb") as vfh:
                    files: dict[str, Any] = {
                        "video": (video_path.name, vfh, "video/mp4"),
                    }
                    thumb_fh = None
                    try:
                        if thumbnail_path is not None and thumbnail_path.exists():
                            thumb_fh = thumbnail_path.open("rb")
                            files["thumbnail"] = (thumbnail_path.name, thumb_fh, "image/jpeg")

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
                            files=files,
                        )
                    finally:
                        if thumb_fh is not None:
                            thumb_fh.close()

                resp.raise_for_status()
                data = resp.json()
                if not data.get("ok"):
                    raise RuntimeError(
                        f"Gagal mengirim video {video_path.name}: {data.get('description')}"
                    )
                return
            except Exception as exc:
                last_exc = exc
                if attempt < UPLOAD_MAX_ATTEMPTS:
                    print(
                        f"[job_runner] Retry {attempt}/{UPLOAD_MAX_ATTEMPTS - 1} kirim video {video_path.name}: {exc}",
                        flush=True,
                    )
                    time.sleep(2.0 * attempt)

        raise RuntimeError(f"Gagal mengirim video {video_path.name}: {last_exc}")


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


def run_job_by_id(
    job_id: str,
    bot_token: str,
    worker_base_url: str,
    callback_secret: str,
) -> bool:
    """Jalankan satu job dengan pengiriman bertahap (foto -> video 1 -> video 2 -> hashtag)."""
    print(f"[job_runner] Mengklaim detail job {job_id} dari Worker...", flush=True)
    tg = TelegramHttpClient(bot_token)
    job: JobPayload | None = None

    try:
        try:
            job = fetch_job_payload(worker_base_url, callback_secret, job_id)
        except JobAlreadyClaimedError:
            print(
                f"[job_runner] Job {job_id} sudah diklaim/diproses sebelumnya, dilewati.",
                flush=True,
            )
            return True

        clean_url = validate_drive_url(job.drive_url)
        clean_hashtag = validate_hashtag(job.hashtag)
        ffmpeg_path, audio_files = check_prerequisites()

        start_time = time.perf_counter()
        files_meta: list[dict[str, str]] = []
        staged_photos: list[dict[str, Any]] = []
        staged_videos: list[dict[str, Any]] = []

        def update_status(text: str) -> None:
            print(f"[job_runner] {text}", flush=True)
            if job is not None:
                tg.safe_edit_message(job.chat_id, job.status_message_id, text)

        with tempfile.TemporaryDirectory(prefix="posting_misi_job_") as job_tmp_str:
            job_tmp = Path(job_tmp_str)

            # 1. Download maks. 2 foto acak dari Google Drive
            update_status("⏳ [1/4] Mendownload foto acak dari Google Drive...")
            selected_photos = download_and_select_photos(clean_url, job_tmp)
            total_photos = len(selected_photos)

            # 2. Kirim foto ke Telegram & stage ke R2 secara paralel
            for idx, photo_path in enumerate(selected_photos, start=1):
                photo_size = format_size(photo_path)
                update_status(f"📤 [2/4] Mengirim foto {idx}/{total_photos} ({photo_size})...")
                tg.safe_chat_action(job.chat_id, "upload_photo")
                with ThreadPoolExecutor(max_workers=2) as pool:
                    r2_future = pool.submit(
                        upload_media_to_worker_r2,
                        worker_base_url,
                        callback_secret,
                        job.job_id,
                        photo_path,
                    )
                    tg.send_photo_or_document(
                        job.chat_id,
                        photo_path,
                        caption=f"Foto {idx}/{total_photos} ({photo_path.name})",
                    )
                    staged_photo = r2_future.result()
                if staged_photo is not None:
                    staged_photos.append(staged_photo)
                files_meta.append({"name": photo_path.name, "size": photo_size})

            # 3. Render & kirim video satu per satu (progressive delivery + upload paralel + hemat RAM)
            photos_for_video = selected_photos[:MAX_VIDEOS]
            total_videos = len(photos_for_video)
            for idx, photo_path in enumerate(photos_for_video, start=1):
                audio_path = random.choice(audio_files)
                video_path = job_tmp / f"video_{idx}.mp4"
                update_status(
                    f"⏳ [3/4] Merender video {idx}/{total_videos} "
                    f"({VIDEO_WIDTH}×{VIDEO_HEIGHT}, {VIDEO_DURATION} detik)..."
                )
                render_ken_burns_video(ffmpeg_path, photo_path, audio_path, video_path)
                video_size = format_size(video_path)
                files_meta.append({"name": video_path.name, "size": video_size})

                thumb_path = make_video_thumbnail(photo_path, job_tmp)
                update_status(
                    f"📤 [3/4] Mengirim video {idx}/{total_videos} ({video_size}) ke Telegram..."
                )
                tg.safe_chat_action(job.chat_id, "upload_video")
                with ThreadPoolExecutor(max_workers=2) as pool:
                    r2_future = pool.submit(
                        upload_media_to_worker_r2,
                        worker_base_url,
                        callback_secret,
                        job.job_id,
                        video_path,
                    )
                    tg.send_video(
                        job.chat_id,
                        video_path,
                        caption=f"Video {idx}/{total_videos} ({video_path.name})",
                        thumbnail_path=thumb_path,
                    )
                    staged_video = r2_future.result()
                if staged_video is not None:
                    staged_videos.append(staged_video)

                # Bersihkan file video & thumbnail segera setelah terkirim
                for temp_file in (video_path, thumb_path):
                    if temp_file is not None and temp_file.exists():
                        try:
                            temp_file.unlink()
                        except OSError:
                            pass
                gc.collect()

            # 4. Kirim hashtag & ringkasan selesai
            update_status("📤 [4/4] Mengirim hashtag & ringkasan...")
            tg.send_message(
                job.chat_id,
                f"<code>{html.escape(clean_hashtag)}</code>",
                parse_mode="HTML",
            )

            elapsed = time.perf_counter() - start_time
            finished_at = format_timestamp()
            file_lines = "\n".join(f"• {item['name']} ({item['size']})" for item in files_meta)
            has_staged_media = bool(staged_photos or staged_videos)
            footer_hint = (
                "<i>Cek preview di atas, lalu tekan tombol Publish untuk tayang ke Meta atau Start Lagi.</i>"
                if has_staged_media
                else "<i>Tekan tombol di bawah untuk membuat konten berikutnya.</i>"
            )
            summary_text = (
                f"✅ <b>Selesai!</b>\n"
                f"Waktu generate: <b>{format_duration(elapsed)}</b> "
                f"(selesai {finished_at})\n\n"
                f"<b>File terkirim:</b>\n"
                f"{html.escape(file_lines)}\n\n"
                f"{footer_hint}"
            )
            tg.send_message(
                job.chat_id,
                summary_text,
                parse_mode="HTML",
                reply_markup=(
                    build_publish_reply_markup(job.job_id)
                    if has_staged_media
                    else START_AGAIN_MARKUP
                ),
            )
            tg.safe_edit_message(
                job.chat_id,
                job.status_message_id,
                "✅ Proses generate & pengiriman selesai.",
            )

        callback_payload: dict[str, Any] = {
            "job_id": job.job_id,
            "status": "completed",
            "elapsed_seconds": round(elapsed, 2),
            "files": files_meta,
            "telegram_notified": True,
        }
        if staged_photos or staged_videos:
            callback_payload["media_manifest"] = {
                "photos": staged_photos,
                "videos": staged_videos,
            }

        post_job_callback(
            worker_base_url,
            callback_secret,
            callback_payload,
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
