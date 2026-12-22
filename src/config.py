"""Konfigurasi path, konstanta media, loader .env, dan helper formatting."""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
ASET_DIR = BASE_DIR / "aset"
AUDIO_DIR = BASE_DIR / "audio"
ENV_PATH = BASE_DIR / ".env"

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png"}
MAX_PHOTOS = 2

VIDEO_WIDTH = 1080
VIDEO_HEIGHT = 1920
VIDEO_FPS = 30
VIDEO_DURATION = 15
AUDIO_FADE_OUT_DURATION = 1
ZOOM_INCREMENT = 0.15  # Slow zoom-in dari 1.00x ke 1.15x selama 15 detik


@dataclass(frozen=True)
class BotConfig:
    """Konfigurasi runtime untuk Telegram Bot."""

    token: str
    allowed_user_ids: set[int]


def configure_console() -> None:
    """Pastikan output terminal mendukung UTF-8 di Windows PowerShell."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def parse_allowed_user_ids(raw_value: str | None) -> set[int]:
    """Parse ALLOWED_USER_IDS dari .env menjadi set integer."""
    if not raw_value or not raw_value.strip():
        return set()

    user_ids: set[int] = set()
    for part in raw_value.split(","):
        cleaned = part.strip()
        if not cleaned:
            continue
        if not cleaned.isdigit():
            raise ValueError(
                f"ALLOWED_USER_IDS tidak valid: '{cleaned}'. Harus berupa angka Telegram User ID."
            )
        user_ids.add(int(cleaned))
    return user_ids


def load_bot_config() -> BotConfig:
    """Muat konfigurasi bot Telegram dari file .env."""
    load_dotenv(dotenv_path=ENV_PATH)

    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    if not token or token == "ISI_TOKEN_BOT_DARI_BOTFATHER":
        raise RuntimeError(
            f"TELEGRAM_BOT_TOKEN belum diatur di {ENV_PATH}.\n"
            "Salin .env.example menjadi .env lalu isi token bot Anda dari @BotFather."
        )

    allowed_ids = parse_allowed_user_ids(os.getenv("ALLOWED_USER_IDS"))
    return BotConfig(token=token, allowed_user_ids=allowed_ids)


def list_audio_files() -> list[Path]:
    """Kembalikan daftar file .mp3 yang tersedia di folder audio/."""
    if not AUDIO_DIR.exists() or not AUDIO_DIR.is_dir():
        return []
    return sorted(
        p for p in AUDIO_DIR.iterdir() if p.is_file() and p.suffix.lower() == ".mp3"
    )


def format_size(path: Path) -> str:
    """Format ukuran file agar mudah dibaca."""
    size = path.stat().st_size
    if size >= 1024 * 1024:
        return f"{size / (1024 * 1024):.2f} MB"
    if size >= 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size} B"


def format_duration(seconds: float) -> str:
    """Format durasi eksekusi agar mudah dibaca."""
    if seconds >= 60:
        minutes = int(seconds // 60)
        rem_seconds = seconds % 60
        return f"{minutes} menit {rem_seconds:.1f} detik"
    return f"{seconds:.1f} detik"
