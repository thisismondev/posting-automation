"""Validasi input dan pengunduhan foto acak dari folder Google Drive."""

from __future__ import annotations

import inspect
import random
import shutil
import tempfile
from pathlib import Path

from src.config import IMAGE_EXTENSIONS, MAX_PHOTOS

try:
    import gdown
except ImportError:
    gdown = None  # type: ignore[assignment]


def ensure_gdown_installed() -> None:
    """Pastikan library gdown tersedia."""
    if gdown is None:
        raise RuntimeError(
            "Library 'gdown' belum terpasang. Jalankan: pip install -r requirements.txt"
        )


def validate_drive_url(drive_url: str) -> str:
    """Bersihkan dan validasi link folder Google Drive."""
    clean_url = drive_url.strip().strip('"').strip("'")
    if not clean_url:
        raise ValueError("Link folder Google Drive tidak boleh kosong.")
    if "drive.google.com" not in clean_url.lower():
        raise ValueError("Link yang dimasukkan bukan link Google Drive yang valid.")
    if "/file/d/" in clean_url.lower():
        raise ValueError(
            "Link yang dimasukkan adalah link file tunggal. Harap gunakan link folder Google Drive."
        )
    return clean_url


def validate_hashtag(hashtag: str) -> str:
    """Bersihkan dan validasi teks hashtag."""
    clean_hashtag = " ".join(hashtag.strip().split())
    if not clean_hashtag:
        raise ValueError("Hashtag tidak boleh kosong.")
    return clean_hashtag


def download_and_select_photos(drive_url: str, output_dir: Path) -> list[Path]:
    """Ambil daftar file di folder Google Drive tanpa mendownload semuanya,
    pilih maksimal 2 foto acak (.jpg/.jpeg/.png), lalu download hanya foto terpilih
    ke folder sementara dan salin ke output_dir."""
    ensure_gdown_installed()

    with tempfile.TemporaryDirectory(prefix="posting_misi_") as tmp_str:
        tmp_dir = Path(tmp_str)

        try:
            listed_files = gdown.download_folder(
                url=drive_url,
                output=str(tmp_dir),
                quiet=True,
                use_cookies=False,
                skip_download=True,
            )
        except Exception as exc:
            raise RuntimeError(
                "Gagal membaca isi folder Google Drive. Pastikan link benar dan izin folder "
                f"diatur ke 'Anyone with the link'. Detail: {exc}"
            ) from exc

        if listed_files is None:
            raise RuntimeError(
                "Gagal membaca isi folder Google Drive (tidak ada data yang dikembalikan). "
                "Pastikan link folder benar dan dapat diakses publik."
            )

        image_entries = [
            entry
            for entry in listed_files
            if hasattr(entry, "id")
            and hasattr(entry, "path")
            and Path(str(entry.path)).suffix.lower() in IMAGE_EXTENSIONS
        ]
        if not image_entries:
            raise RuntimeError(
                "Tidak ditemukan file foto (.jpg/.jpeg/.png) di folder Google Drive tersebut."
            )

        selected_entries = random.sample(
            image_entries,
            k=min(MAX_PHOTOS, len(image_entries)),
        )

        download_params = inspect.signature(gdown.download).parameters
        copied_photos: list[Path] = []
        used_names: set[str] = set()

        for idx, entry in enumerate(selected_entries, start=1):
            orig_path = Path(str(entry.path))
            dest_name = orig_path.name
            if dest_name.lower() in used_names:
                dest_name = f"{orig_path.stem}_{idx}{orig_path.suffix}"
            used_names.add(dest_name.lower())

            tmp_file = tmp_dir / dest_name
            file_kwargs: dict[str, object] = {
                "id": str(entry.id),
                "output": str(tmp_file),
                "quiet": True,
                "use_cookies": False,
            }
            if "clobber" in download_params:
                file_kwargs["clobber"] = True

            try:
                downloaded_path = gdown.download(**file_kwargs)
            except Exception as exc:
                raise RuntimeError(
                    f"Gagal mendownload foto '{dest_name}' dari Google Drive. Detail: {exc}"
                ) from exc

            if not downloaded_path or not tmp_file.exists():
                raise RuntimeError(
                    f"Gagal mendownload foto '{dest_name}' dari Google Drive."
                )

            dest = output_dir / dest_name
            shutil.move(str(tmp_file), str(dest))
            copied_photos.append(dest)

    return copied_photos
