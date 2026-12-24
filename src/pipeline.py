"""Orkestrasi pipeline pembuatan konten harian (dipakai bersama oleh CLI & Telegram Bot)."""

from __future__ import annotations

import random
import shutil
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Callable

from src.config import (
    ASET_DIR,
    AUDIO_DIR,
    configure_console,
    format_duration,
    format_size,
    list_audio_files,
)
from src.drive import (
    download_and_select_photos,
    ensure_gdown_installed,
    validate_drive_url,
    validate_hashtag,
)
from src.video import find_ffmpeg, render_ken_burns_video


@dataclass(frozen=True)
class GenerateResult:
    """Hasil eksekusi pipeline generate konten harian."""

    photos: list[Path]
    videos: list[tuple[Path, str]]
    caption_path: Path
    hashtag: str
    elapsed_seconds: float
    finished_at: str

    @property
    def saved_files(self) -> list[Path]:
        return [*self.photos, *(v for v, _ in self.videos), self.caption_path]


def check_prerequisites() -> tuple[str, list[Path]]:
    """Validasi ketersediaan library gdown, FFmpeg, dan file audio .mp3."""
    ensure_gdown_installed()
    ffmpeg_path = find_ffmpeg()

    if not AUDIO_DIR.exists() or not AUDIO_DIR.is_dir():
        raise RuntimeError(f"Folder audio tidak ditemukan: {AUDIO_DIR}")

    audio_files = list_audio_files()
    if not audio_files:
        raise RuntimeError(f"Tidak ada file .mp3 ditemukan di folder: {AUDIO_DIR}")

    return ffmpeg_path, audio_files


def prepare_aset_dir(target_dir: Path = ASET_DIR) -> None:
    """Buat folder output jika belum ada, lalu bersihkan seluruh isi sebelumnya."""
    target_dir.mkdir(parents=True, exist_ok=True)
    for item in target_dir.iterdir():
        if item.is_dir():
            shutil.rmtree(item)
        else:
            item.unlink()


def save_caption(hashtag: str, target_dir: Path = ASET_DIR) -> Path:
    """Simpan hashtag ke caption.txt (UTF-8)."""
    caption_path = target_dir / "caption.txt"
    caption_path.write_text(hashtag + "\n", encoding="utf-8")
    return caption_path


def generate_assets(
    drive_url: str,
    hashtag: str,
    on_progress: Callable[[str], None] | None = None,
    output_dir: Path | None = None,
) -> GenerateResult:
    """Jalankan seluruh pipeline generate konten harian."""
    notify = on_progress or (lambda _msg: None)
    target_dir = output_dir or ASET_DIR

    clean_url = validate_drive_url(drive_url)
    clean_hashtag = validate_hashtag(hashtag)

    start_time = time.perf_counter()
    ffmpeg_path, audio_files = check_prerequisites()

    notify("[1/4] Menyiapkan ruang kerja...")
    prepare_aset_dir(target_dir)

    notify("[2/4] Mendownload foto dari Google Drive & memilih secara acak...")
    selected_photos = download_and_select_photos(clean_url, target_dir)

    notify(f"[3/4] Merender {len(selected_photos)} video vertikal 9:16 (15 detik)...")
    rendered_videos: list[tuple[Path, str]] = []
    for idx, photo_path in enumerate(selected_photos, start=1):
        audio_path = random.choice(audio_files)
        video_path = target_dir / f"video_{idx}.mp4"
        notify(f"      - Merender {video_path.name} (audio: {audio_path.name})...")
        render_ken_burns_video(ffmpeg_path, photo_path, audio_path, video_path)
        rendered_videos.append((video_path, audio_path.name))

    notify("[4/4] Menyimpan hashtag ke caption.txt...")
    caption_path = save_caption(clean_hashtag, target_dir)

    elapsed = time.perf_counter() - start_time
    finished_at = datetime.now().strftime("%d-%m-%Y %H:%M:%S")

    return GenerateResult(
        photos=selected_photos,
        videos=rendered_videos,
        caption_path=caption_path,
        hashtag=clean_hashtag,
        elapsed_seconds=elapsed,
        finished_at=finished_at,
    )


def run_cli(drive_url: str | None = None, hashtag: str | None = None) -> int:
    """Jalankan generator melalui terminal (interaktif maupun via argumen --url / --hashtag)."""
    configure_console()

    try:
        print("=== Generator Konten Harian ===\n")
        resolved_url = (
            validate_drive_url(drive_url)
            if drive_url is not None
            else validate_drive_url(input("Masukkan link folder Google Drive: "))
        )
        resolved_hashtag = (
            validate_hashtag(hashtag)
            if hashtag is not None
            else validate_hashtag(input("Masukkan hashtag: "))
        )

        print()
        result = generate_assets(resolved_url, resolved_hashtag, on_progress=print)
    except KeyboardInterrupt:
        print("\n[DIBATALKAN] Proses dihentikan oleh pengguna.")
        return 130
    except Exception as exc:
        print(f"\n[GAGAL] {exc}")
        return 1

    print("\n=== SELESAI ===")
    print(f"Status : BERHASIL ({len(result.saved_files)} file tersimpan di folder aset/)")
    print(f"Waktu  : {format_duration(result.elapsed_seconds)} (selesai {result.finished_at})")
    print("Daftar file di aset/:")
    for file_path in result.saved_files:
        print(f"  - {file_path.name} ({format_size(file_path)})")

    return 0
