"""Runner eksekusi job render: ambil job dari Worker, kirim bertahap (foto -> video 1 -> video 2), lalu callback."""

from __future__ import annotations

import gc
import html
import random
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import httpx

from src.config import (
    MAX_VIDEOS,
    PHOTO_JPEG_QUALITY,
    PHOTO_MAX_DIMENSION,
    PHOTO_OPTIMIZE,
    PHOTO_OPTIMIZE_THRESHOLD_BYTES,
    VIDEO_DURATION,
    VIDEO_FPS,
    VIDEO_HEIGHT,
    VIDEO_WIDTH,
    format_duration,
    format_size,
    format_timestamp,
)
from src.drive import download_and_select_photos, validate_drive_url, validate_hashtag
from src.pipeline import check_prerequisites
from src.video import RenderCancelledError, render_ken_burns_video

try:
    from PIL import Image, ImageOps
except ImportError:
    Image = None  # type: ignore[assignment]
    ImageOps = None  # type: ignore[assignment]

TELEGRAM_PHOTO_MAX_BYTES = int(9.5 * 1024 * 1024)
TELEGRAM_URL_PHOTO_MAX_BYTES = int(4.8 * 1024 * 1024)
TELEGRAM_URL_VIDEO_MAX_BYTES = int(19.5 * 1024 * 1024)
TELEGRAM_API_BASE = "https://api.telegram.org"
TELEGRAM_COPY_TEXT_MAX_LEN = 256
UPLOAD_MAX_ATTEMPTS = 3
CHAT_ACTION_HEARTBEAT_SECONDS = 4.0
STATUS_TICKER_INTERVAL_SECONDS = 10.0

START_AGAIN_MARKUP: dict[str, Any] = {
    "inline_keyboard": [
        [{"text": "🚀 Start Lagi", "callback_data": "start_render_flow", "style": "success"}],
    ],
}

ERROR_RETRY_MARKUP: dict[str, Any] = {
    "inline_keyboard": [
        [{"text": "🚀 Start Lagi", "callback_data": "start_render_flow", "style": "primary"}],
    ],
}


def build_publish_reply_markup(job_id: str, hashtag: str = "") -> dict[str, Any]:
    """Tombol konfirmasi Publish ke Meta & Salin Hashtag di bawah ringkasan hasil render."""
    rows: list[list[dict[str, Any]]] = []
    clean_tag = hashtag.strip()
    if 1 <= len(clean_tag) <= TELEGRAM_COPY_TEXT_MAX_LEN:
        rows.append([{"text": "📋 Salin Hashtag", "copy_text": {"text": clean_tag}}])

    rows.extend(
        [
            [
                {
                    "text": "📤 Publish Semua (Akun Terhubung)",
                    "callback_data": f"pub:{job_id}:all",
                    "style": "primary",
                }
            ],
            [
                {"text": "📘 FB Page", "callback_data": f"pub:{job_id}:facebook_page"},
                {"text": "📸 Instagram", "callback_data": f"pub:{job_id}:instagram"},
            ],
            [
                {"text": "🧵 Threads", "callback_data": f"pub:{job_id}:threads"},
                {"text": "🎵 TikTok", "callback_data": f"pub:{job_id}:tiktok"},
            ],
            [{"text": "🚀 Start Lagi", "callback_data": "start_render_flow", "style": "success"}],
        ]
    )
    return {"inline_keyboard": rows}


def format_mm_ss(seconds: float) -> str:
    """Format durasi berjalan menjadi MM:SS untuk header Live Status Card."""
    total_sec = max(0, int(seconds))
    mins, secs = divmod(total_sec, 60)
    return f"{mins:02d}:{secs:02d}"


class ChatActionHeartbeat:
    """Thread ringan untuk menjaga indikator sendChatAction Telegram tetap aktif (expired tiap 5 dtk)."""

    def __init__(
        self,
        send_action_fn: Callable[[str], None],
        interval_seconds: float = CHAT_ACTION_HEARTBEAT_SECONDS,
    ) -> None:
        self._send_action_fn = send_action_fn
        self._interval = max(1.0, interval_seconds)
        self._lock = threading.Lock()
        self._action: str | None = None
        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self, action: str) -> None:
        with self._lock:
            self._action = action
            if self._thread is not None and self._thread.is_alive():
                self._wake_event.set()
                return
            self._stop_event.clear()
            self._wake_event.clear()
            self._thread = threading.Thread(
                target=self._loop,
                name="tg-chat-action-heartbeat",
                daemon=True,
            )
            self._thread.start()

    def set_action(self, action: str) -> None:
        with self._lock:
            changed = self._action != action
            self._action = action
        if self._thread is None or not self._thread.is_alive():
            self.start(action)
        elif changed:
            self._wake_event.set()

    def stop(self) -> None:
        self._stop_event.set()
        self._wake_event.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)

    def _loop(self) -> None:
        while not self._stop_event.is_set():
            with self._lock:
                current_action = self._action
            if current_action:
                try:
                    self._send_action_fn(current_action)
                except Exception:
                    pass
            self._wake_event.clear()
            self._wake_event.wait(timeout=self._interval)


@dataclass
class _StageEntry:
    key: str
    title: str
    status: str = "pending"  # pending | active | done | failed
    detail: str = "Menunggu"


class RenderStatusTracker:
    """Kelola Live Status Card checklist HTML + throttling edit + bottom-pinning."""

    _STATUS_ICONS = {
        "pending": "○ ",
        "active": "⏳",
        "done": "✅",
        "failed": "❌",
    }

    def __init__(
        self,
        tg_client: Any,
        chat_id: str,
        initial_message_id: int | None,
        total_videos: int = MAX_VIDEOS,
        min_edit_interval: float = 2.5,
        clock_fn: Callable[[], float] = time.perf_counter,
    ) -> None:
        self._tg = tg_client
        self._chat_id = chat_id
        self._message_id = initial_message_id
        self._min_edit_interval = min_edit_interval
        self._clock = clock_fn
        self._started_at = self._clock()
        self._last_edit_at = 0.0
        self._last_sent_text: str | None = None
        self._lock = threading.Lock()
        self._ticker_stop = threading.Event()
        self._ticker_thread: threading.Thread | None = None
        self._active_stage_title = "Persiapan"
        self._stages: list[_StageEntry] = self._build_stages(max(1, total_videos))

    @staticmethod
    def _build_stages(total_videos: int) -> list[_StageEntry]:
        stages = [
            _StageEntry(key="drive", title="Google Drive"),
            _StageEntry(key="photos", title="Kirim Foto & Staging"),
        ]
        for idx in range(1, total_videos + 1):
            label = f"Video {idx}/{total_videos}" if total_videos > 1 else "Render & Kirim Video"
            stages.append(_StageEntry(key=f"video_{idx}", title=label))
        stages.append(_StageEntry(key="finalize", title="Finalisasi"))
        return stages

    @property
    def current_message_id(self) -> int | None:
        with self._lock:
            return self._message_id

    @property
    def active_stage_title(self) -> str:
        with self._lock:
            return self._active_stage_title

    def set_video_count(self, total_videos: int) -> None:
        """Sesuaikan jumlah tahap video jika foto terpilih lebih sedikit dari MAX_VIDEOS."""
        safe_count = max(1, total_videos)
        with self._lock:
            existing = {s.key: s for s in self._stages}
            rebuilt = self._build_stages(safe_count)
            for item in rebuilt:
                prev = existing.get(item.key)
                if prev is not None:
                    item.status = prev.status
                    item.detail = prev.detail
            self._stages = rebuilt

    def update_stage(
        self,
        key: str,
        status: str,
        detail: str,
        *,
        force_sync: bool = True,
    ) -> None:
        with self._lock:
            for stage in self._stages:
                if stage.key == key:
                    stage.status = status
                    stage.detail = detail
                    if status in ("active", "failed"):
                        self._active_stage_title = stage.title
                    break
        print(f"[job_runner] [{key}:{status}] {detail}", flush=True)
        if force_sync:
            self.sync(force=True)

    def render_html(self) -> str:
        with self._lock:
            elapsed = self._clock() - self._started_at
            lines = [f"⚙️ <b>Memproses Konten...</b>  <code>({format_mm_ss(elapsed)})</code>", ""]
            for idx, stage in enumerate(self._stages, start=1):
                icon = self._STATUS_ICONS.get(stage.status, "○ ")
                lines.append(
                    f"{icon} <b>{idx}. {html.escape(stage.title)}</b> — {html.escape(stage.detail)}"
                )
            return "\n".join(lines)

    def sync(self, *, force: bool = False) -> bool:
        with self._lock:
            now = self._clock()
            if not force and (now - self._last_edit_at) < self._min_edit_interval:
                return False
            text = self._render_html_unlocked()
            if text == self._last_sent_text:
                return False
            msg_id = self._message_id

        edited = False
        if msg_id is not None:
            edited = self._tg.safe_edit_message(
                self._chat_id,
                msg_id,
                text,
                parse_mode="HTML",
                disable_web_page_preview=True,
            )

        if not edited and force:
            try:
                new_id = self._tg.send_message(
                    self._chat_id,
                    text,
                    parse_mode="HTML",
                    disable_web_page_preview=True,
                )
                if new_id is not None:
                    with self._lock:
                        self._message_id = new_id
                        self._last_sent_text = text
                        self._last_edit_at = self._clock()
                    return True
            except Exception:
                return False

        if edited:
            with self._lock:
                self._last_sent_text = text
                self._last_edit_at = self._clock()
        return edited

    def _render_html_unlocked(self) -> str:
        elapsed = self._clock() - self._started_at
        lines = [f"⚙️ <b>Memproses Konten...</b>  <code>({format_mm_ss(elapsed)})</code>", ""]
        for idx, stage in enumerate(self._stages, start=1):
            icon = self._STATUS_ICONS.get(stage.status, "○ ")
            lines.append(
                f"{icon} <b>{idx}. {html.escape(stage.title)}</b> — {html.escape(stage.detail)}"
            )
        return "\n".join(lines)

    def reposition(self) -> None:
        """Hapus status card lama (yang tertutup media) dan kirim ulang di bagian paling bawah chat."""
        with self._lock:
            old_id = self._message_id
            text = self._render_html_unlocked()

        if old_id is not None:
            self._tg.safe_delete_message(self._chat_id, old_id)

        try:
            new_id = self._tg.send_message(
                self._chat_id,
                text,
                parse_mode="HTML",
                disable_web_page_preview=True,
            )
            with self._lock:
                self._message_id = new_id
                self._last_sent_text = text
                self._last_edit_at = self._clock()
        except Exception:
            with self._lock:
                self._message_id = None

    def start_ticker(self, interval_seconds: float = STATUS_TICKER_INTERVAL_SECONDS) -> None:
        self.stop_ticker()
        self._ticker_stop.clear()
        interval = max(3.0, interval_seconds)

        def _tick_loop() -> None:
            while not self._ticker_stop.wait(timeout=interval):
                self.sync(force=False)

        self._ticker_thread = threading.Thread(
            target=_tick_loop,
            name="tg-status-ticker",
            daemon=True,
        )
        self._ticker_thread.start()

    def stop_ticker(self) -> None:
        self._ticker_stop.set()
        thread = self._ticker_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)
        self._ticker_thread = None

    def cleanup(self) -> None:
        """Hentikan ticker & hapus kartu status sementara sebelum mengirim ringkasan akhir."""
        self.stop_ticker()
        with self._lock:
            msg_id = self._message_id
            self._message_id = None
        if msg_id is not None:
            self._tg.safe_delete_message(self._chat_id, msg_id)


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
                item: dict[str, Any] = {
                    "name": file_path.name,
                    "r2_key": str(data["r2_key"]),
                    "content_type": str(data.get("content_type") or content_type),
                    "size_bytes": int(data.get("size_bytes") or file_size),
                }
                signed_url = str(data.get("signed_url") or "").strip()
                if signed_url:
                    item["signed_url"] = signed_url
                return item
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


def optimize_photo_for_delivery(
    photo_path: Path,
    work_dir: Path,
    *,
    enabled: bool = PHOTO_OPTIMIZE,
    max_dimension: int = PHOTO_MAX_DIMENSION,
    jpeg_quality: int = PHOTO_JPEG_QUALITY,
    threshold_bytes: int = PHOTO_OPTIMIZE_THRESHOLD_BYTES,
) -> Path:
    """Kompresi & resize foto besar (hemat outbound bandwidth Render & di bawah batas 5 MB URL Telegram)."""
    if not enabled or Image is None or ImageOps is None:
        return photo_path

    try:
        orig_size = photo_path.stat().st_size
        with Image.open(photo_path) as probe:
            orig_w, orig_h = probe.size
            img_format = probe.format

        needs_resize = max(orig_w, orig_h) > max_dimension
        if orig_size <= threshold_bytes and not needs_resize:
            return photo_path

        with Image.open(photo_path) as raw_img:
            if img_format == "JPEG":
                raw_img.draft("RGB", (max_dimension * 2, max_dimension * 2))
            oriented = ImageOps.exif_transpose(raw_img).convert("RGB")
            if max(oriented.width, oriented.height) > max_dimension:
                oriented.thumbnail((max_dimension, max_dimension), Image.Resampling.LANCZOS)

        out_path = work_dir / f"{photo_path.stem}_opt.jpg"
        oriented.save(out_path, format="JPEG", quality=jpeg_quality, optimize=True)
        del oriented
        gc.collect()

        if out_path.exists() and (out_path.stat().st_size < orig_size or needs_resize):
            return out_path
        if out_path.exists():
            out_path.unlink()
        return photo_path
    except Exception:
        return photo_path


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
        self._action_client = httpx.Client(timeout=httpx.Timeout(15.0, connect=10.0))

    def close(self) -> None:
        self._action_client.close()
        self._client.close()

    def _post_json(
        self,
        method: str,
        payload: dict[str, Any],
        *,
        use_action_client: bool = False,
    ) -> dict[str, Any]:
        client = self._action_client if use_action_client else self._client
        resp = client.post(f"{self._base}/{method}", json=payload)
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
        disable_web_page_preview: bool = False,
    ) -> int | None:
        payload: dict[str, Any] = {"chat_id": chat_id, "text": text}
        if parse_mode:
            payload["parse_mode"] = parse_mode
        if reply_markup is not None:
            payload["reply_markup"] = reply_markup
        if disable_web_page_preview:
            payload["link_preview_options"] = {"is_disabled": True}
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
        disable_web_page_preview: bool = False,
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
        if disable_web_page_preview:
            payload["link_preview_options"] = {"is_disabled": True}
        try:
            self._post_json("editMessageText", payload)
            return True
        except Exception as exc:
            if "message is not modified" in str(exc).lower():
                return True
            return False

    def safe_delete_message(self, chat_id: str, message_id: int | None) -> bool:
        if not message_id:
            return False
        try:
            self._post_json("deleteMessage", {"chat_id": chat_id, "message_id": message_id})
            return True
        except Exception:
            return False

    def safe_chat_action(self, chat_id: str, action: str) -> None:
        try:
            self._post_json(
                "sendChatAction",
                {"chat_id": chat_id, "action": action},
                use_action_client=True,
            )
        except Exception:
            pass

    def send_photo_or_document(
        self,
        chat_id: str,
        photo_path: Path,
        caption: str,
        *,
        photo_url: str | None = None,
    ) -> None:
        file_size = photo_path.stat().st_size
        if photo_url and file_size <= TELEGRAM_URL_PHOTO_MAX_BYTES:
            try:
                self._post_json(
                    "sendPhoto",
                    {"chat_id": chat_id, "photo": photo_url, "caption": caption},
                )
                print(
                    f"[job_runner] Foto {photo_path.name} terkirim via URL R2 (0 MB egress Render).",
                    flush=True,
                )
                return
            except Exception as url_exc:
                print(
                    f"[job_runner] Fallback upload lokal foto {photo_path.name} (URL gagal: {url_exc})",
                    flush=True,
                )

        last_exc: Exception | None = None
        for attempt in range(1, UPLOAD_MAX_ATTEMPTS + 1):
            try:
                if file_size <= TELEGRAM_PHOTO_MAX_BYTES:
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
        *,
        video_url: str | None = None,
    ) -> None:
        file_size = video_path.stat().st_size
        if video_url and file_size <= TELEGRAM_URL_VIDEO_MAX_BYTES:
            try:
                self._post_json(
                    "sendVideo",
                    {
                        "chat_id": chat_id,
                        "video": video_url,
                        "caption": caption,
                        "width": VIDEO_WIDTH,
                        "height": VIDEO_HEIGHT,
                        "duration": VIDEO_DURATION,
                        "supports_streaming": True,
                    },
                )
                print(
                    f"[job_runner] Video {video_path.name} terkirim via URL R2 (0 MB egress Render).",
                    flush=True,
                )
                return
            except Exception as url_exc:
                print(
                    f"[job_runner] Fallback upload lokal video {video_path.name} (URL gagal: {url_exc})",
                    flush=True,
                )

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


def _strip_manifest_item(staged: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": staged["name"],
        "r2_key": staged["r2_key"],
        "content_type": staged["content_type"],
        "size_bytes": staged["size_bytes"],
    }


def _check_not_cancelled(cancel_event: threading.Event | None) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise RenderCancelledError(
            "Proses dihentikan karena mesin render sedang restart/spin-down."
        )


def run_job_by_id(
    job_id: str,
    bot_token: str,
    worker_base_url: str,
    callback_secret: str,
    cancel_event: threading.Event | None = None,
) -> bool:
    """Jalankan satu job dengan Live Status Card, heartbeat chat action, dan R2-first delivery."""
    print(f"[job_runner] Mengklaim detail job {job_id} dari Worker...", flush=True)
    tg = TelegramHttpClient(bot_token)
    job: JobPayload | None = None
    tracker: RenderStatusTracker | None = None
    heartbeat: ChatActionHeartbeat | None = None

    try:
        try:
            job = fetch_job_payload(worker_base_url, callback_secret, job_id)
        except JobAlreadyClaimedError:
            print(
                f"[job_runner] Job {job_id} sudah diklaim/diproses sebelumnya, dilewati.",
                flush=True,
            )
            return True

        _check_not_cancelled(cancel_event)
        clean_url = validate_drive_url(job.drive_url)
        clean_hashtag = validate_hashtag(job.hashtag)
        ffmpeg_path, audio_files = check_prerequisites()

        start_time = time.perf_counter()
        files_meta: list[dict[str, str]] = []
        file_detail_lines: list[str] = []
        staged_photos: list[dict[str, Any]] = []
        staged_videos: list[dict[str, Any]] = []

        tracker = RenderStatusTracker(
            tg_client=tg,
            chat_id=job.chat_id,
            initial_message_id=job.status_message_id,
            total_videos=MAX_VIDEOS,
        )
        heartbeat = ChatActionHeartbeat(lambda act: tg.safe_chat_action(job.chat_id, act))
        heartbeat.start("typing")

        with tempfile.TemporaryDirectory(prefix="posting_misi_job_") as job_tmp_str:
            job_tmp = Path(job_tmp_str)

            # 1. Download maks. 2 foto acak dari Google Drive
            drive_start = time.perf_counter()
            tracker.update_stage("drive", "active", "Mengunduh foto acak dari Google Drive...")
            selected_photos = download_and_select_photos(clean_url, job_tmp)
            _check_not_cancelled(cancel_event)
            total_photos = len(selected_photos)
            drive_elapsed = time.perf_counter() - drive_start
            tracker.update_stage(
                "drive",
                "done",
                f"{total_photos} foto dipilih ({drive_elapsed:.1f} dtk)",
            )

            # Optimasi ukuran foto DSLR raksasa sebelum upload (hemat bandwidth Render & RAM)
            ready_photos: list[Path] = []
            for raw_photo in selected_photos:
                opt_photo = optimize_photo_for_delivery(raw_photo, job_tmp)
                if opt_photo != raw_photo:
                    target_photo = job_tmp / f"{raw_photo.stem}.jpg"
                    try:
                        raw_photo.unlink(missing_ok=True)
                    except OSError:
                        pass
                    opt_photo.replace(target_photo)
                    ready_photos.append(target_photo)
                else:
                    ready_photos.append(raw_photo)

            photos_for_video = ready_photos[:MAX_VIDEOS]
            total_videos = len(photos_for_video)
            tracker.set_video_count(total_videos)

            # 2. Upload 1x ke R2 (single-stream hemat RAM), lalu kirim foto ke Telegram via URL R2
            heartbeat.set_action("upload_photo")
            for idx, photo_path in enumerate(ready_photos, start=1):
                _check_not_cancelled(cancel_event)
                photo_size = format_size(photo_path)
                tracker.update_stage(
                    "photos",
                    "active",
                    f"Mengirim foto {idx}/{total_photos} ({photo_size})...",
                )
                staged_photo = upload_media_to_worker_r2(
                    worker_base_url,
                    callback_secret,
                    job.job_id,
                    photo_path,
                )
                photo_url = str(staged_photo.get("signed_url") or "") if staged_photo else None
                tg.send_photo_or_document(
                    job.chat_id,
                    photo_path,
                    caption=f"Foto {idx}/{total_photos} ({photo_path.name})",
                    photo_url=photo_url or None,
                )
                if staged_photo is not None:
                    staged_photos.append(_strip_manifest_item(staged_photo))
                files_meta.append({"name": photo_path.name, "size": photo_size})
                file_detail_lines.append(f"• {photo_path.name} — {photo_size}")

            tracker.update_stage(
                "photos",
                "done",
                f"{total_photos}/{total_photos} foto terkirim",
                force_sync=False,
            )
            tracker.reposition()

            # 3. Render & kirim video satu per satu (R2-first URL + bottom-pinning + hemat RAM)
            for idx, photo_path in enumerate(photos_for_video, start=1):
                _check_not_cancelled(cancel_event)
                stage_key = f"video_{idx}"
                audio_path = random.choice(audio_files)
                video_path = job_tmp / f"video_{idx}.mp4"
                render_start = time.perf_counter()

                heartbeat.set_action("typing")
                tracker.update_stage(
                    stage_key,
                    "active",
                    f"Merender {VIDEO_WIDTH}×{VIDEO_HEIGHT} · {VIDEO_FPS}fps ({VIDEO_DURATION} dtk)...",
                )
                tracker.start_ticker()
                try:
                    render_ken_burns_video(
                        ffmpeg_path,
                        photo_path,
                        audio_path,
                        video_path,
                        cancel_event=cancel_event,
                    )
                finally:
                    tracker.stop_ticker()

                _check_not_cancelled(cancel_event)
                render_elapsed = time.perf_counter() - render_start
                video_size = format_size(video_path)
                files_meta.append({"name": video_path.name, "size": video_size})
                file_detail_lines.append(
                    f"• {video_path.name} — {video_size} (audio: {audio_path.name})"
                )

                heartbeat.set_action("upload_video")
                tracker.update_stage(
                    stage_key,
                    "active",
                    f"Mengunggah video ({video_size}) ke R2 & Telegram...",
                )
                staged_video = upload_media_to_worker_r2(
                    worker_base_url,
                    callback_secret,
                    job.job_id,
                    video_path,
                )
                video_url = str(staged_video.get("signed_url") or "") if staged_video else None
                thumb_path = None if video_url else make_video_thumbnail(photo_path, job_tmp)
                tg.send_video(
                    job.chat_id,
                    video_path,
                    caption=f"Video {idx}/{total_videos} ({video_path.name})",
                    thumbnail_path=thumb_path,
                    video_url=video_url or None,
                )
                if staged_video is not None:
                    staged_videos.append(_strip_manifest_item(staged_video))

                # Bersihkan file video & thumbnail segera setelah terkirim
                for temp_file in (video_path, thumb_path):
                    if temp_file is not None and temp_file.exists():
                        try:
                            temp_file.unlink()
                        except OSError:
                            pass
                gc.collect()

                tracker.update_stage(
                    stage_key,
                    "done",
                    f"Terkirim ({video_size} · render {render_elapsed:.1f} dtk)",
                    force_sync=False,
                )
                if idx < total_videos:
                    tracker.reposition()

            # 4. Hapus kartu progres sementara & kirim Kartu Ringkasan Selesai
            heartbeat.set_action("typing")
            tracker.update_stage("finalize", "active", "Menyusun ringkasan...", force_sync=False)
            tracker.cleanup()
            heartbeat.stop()

            elapsed = time.perf_counter() - start_time
            finished_at = format_timestamp()
            details_block = "\n".join(file_detail_lines)
            has_staged_media = bool(staged_photos or staged_videos)
            footer_hint = (
                "<i>Cek preview media di atas, lalu tekan tombol Publish atau Start Lagi di bawah.</i>"
                if has_staged_media
                else "<i>Tekan tombol di bawah untuk membuat konten berikutnya.</i>"
            )
            summary_text = (
                "✅ <b>Konten Siap Diposting!</b>\n"
                f"⏱️ Waktu generate: <b>{format_duration(elapsed)}</b> "
                f"(selesai {finished_at})\n\n"
                f"<b>Hashtag:</b>\n"
                f"<code>{html.escape(clean_hashtag)}</code>\n\n"
                f"<blockquote expandable><b>Rincian File ({len(files_meta)} file):</b>\n"
                f"{html.escape(details_block)}</blockquote>\n\n"
                f"{footer_hint}"
            )
            tg.send_message(
                job.chat_id,
                summary_text,
                parse_mode="HTML",
                reply_markup=(
                    build_publish_reply_markup(job.job_id, clean_hashtag)
                    if has_staged_media
                    else START_AGAIN_MARKUP
                ),
                disable_web_page_preview=True,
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
        if tracker is not None:
            tracker.stop_ticker()
        if heartbeat is not None:
            heartbeat.stop()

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
            stage_label = tracker.active_stage_title if tracker is not None else "Persiapan"
            target_msg_id = (
                tracker.current_message_id if tracker is not None else job.status_message_id
            )
            if isinstance(exc, RenderCancelledError):
                err_text = (
                    "⚠️ <b>Render Dihentikan Sementara</b>\n"
                    f"Tahap terakhir: <b>{html.escape(stage_label)}</b>\n\n"
                    "Mesin render sedang restart atau spin-down (Render Free Plan).\n"
                    "<i>Silakan tekan tombol di bawah untuk mengulang.</i>"
                )
            else:
                err_text = (
                    "❌ <b>Gagal Memproses Konten</b>\n"
                    f"Tahap gagal: <b>{html.escape(stage_label)}</b>\n\n"
                    f"<blockquote expandable><b>Detail Teknis:</b>\n"
                    f"{html.escape(err_msg[:3000])}</blockquote>\n\n"
                    "<i>Periksa kembali link folder Google Drive lalu tekan tombol di bawah.</i>"
                )
            edited = tg.safe_edit_message(
                job.chat_id,
                target_msg_id,
                err_text,
                parse_mode="HTML",
                reply_markup=ERROR_RETRY_MARKUP,
                disable_web_page_preview=True,
            )
            if edited:
                telegram_notified = True
            else:
                try:
                    tg.send_message(
                        job.chat_id,
                        err_text,
                        parse_mode="HTML",
                        reply_markup=ERROR_RETRY_MARKUP,
                        disable_web_page_preview=True,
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
        if tracker is not None:
            tracker.stop_ticker()
        if heartbeat is not None:
            heartbeat.stop()
        tg.close()
