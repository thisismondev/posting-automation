"""Otomasi pembuatan konten harian (foto Facebook + video Reels/Shorts 9:16 + caption)."""

from __future__ import annotations

import inspect
import random
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

try:
    import gdown
except ImportError:
    gdown = None  # type: ignore[assignment]

try:
    from PIL import Image, ImageOps
except ImportError:
    Image = None  # type: ignore[assignment]
    ImageOps = None  # type: ignore[assignment]


BASE_DIR = Path(__file__).resolve().parent
ASET_DIR = BASE_DIR / "aset"
AUDIO_DIR = BASE_DIR / "audio"

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png"}
MAX_PHOTOS = 2

VIDEO_WIDTH = 1080
VIDEO_HEIGHT = 1920
VIDEO_FPS = 30
VIDEO_DURATION = 15
AUDIO_FADE_OUT_DURATION = 1
ZOOM_INCREMENT = 0.15  # Slow zoom-in dari 1.00x ke 1.15x selama 15 detik


def configure_console() -> None:
    """Pastikan output terminal mendukung UTF-8 (emoji & karakter khusus di PowerShell)."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def prompt_user_inputs() -> tuple[str, str]:
    """Minta input link folder Google Drive dan hashtag dari terminal."""
    print("=== Generator Konten Harian ===\n")

    drive_url = input("Masukkan link folder Google Drive: ").strip().strip('"').strip("'")
    if not drive_url:
        raise ValueError("Link folder Google Drive tidak boleh kosong.")
    if "drive.google.com" not in drive_url.lower():
        raise ValueError("Link yang dimasukkan bukan link Google Drive yang valid.")
    if "/file/d/" in drive_url.lower():
        raise ValueError(
            "Link yang dimasukkan adalah link file tunggal. Harap gunakan link folder Google Drive."
        )

    hashtag = input("Masukkan hashtag: ").strip()
    if not hashtag:
        raise ValueError("Hashtag tidak boleh kosong.")

    return drive_url, hashtag


def check_prerequisites() -> tuple[str, list[Path]]:
    """Validasi ketersediaan library gdown, executable ffmpeg, dan file audio .mp3."""
    if gdown is None:
        raise RuntimeError(
            "Library 'gdown' belum terpasang. Jalankan: pip install -r requirements.txt"
        )

    ffmpeg_path = shutil.which("ffmpeg")
    if not ffmpeg_path:
        raise RuntimeError(
            "FFmpeg tidak ditemukan di PATH. Install terlebih dahulu (contoh: "
            "winget install Gyan.FFmpeg), lalu buka ulang PowerShell."
        )

    if not AUDIO_DIR.exists() or not AUDIO_DIR.is_dir():
        raise RuntimeError(f"Folder audio tidak ditemukan: {AUDIO_DIR}")

    audio_files = sorted(
        p for p in AUDIO_DIR.iterdir() if p.is_file() and p.suffix.lower() == ".mp3"
    )
    if not audio_files:
        raise RuntimeError(f"Tidak ada file .mp3 ditemukan di folder: {AUDIO_DIR}")

    return ffmpeg_path, audio_files


def prepare_aset_dir() -> None:
    """Buat folder aset/ jika belum ada, lalu bersihkan seluruh isi sebelumnya."""
    ASET_DIR.mkdir(parents=True, exist_ok=True)
    for item in ASET_DIR.iterdir():
        if item.is_dir():
            shutil.rmtree(item)
        else:
            item.unlink()


def download_and_select_photos(drive_url: str) -> list[Path]:
    """Download isi folder Google Drive ke direktori sementara, pilih maksimal 2 foto acak,
    dan salin ke aset/. Sisa file di direktori sementara otomatis terhapus."""
    with tempfile.TemporaryDirectory(prefix="posting_misi_") as tmp_str:
        tmp_dir = Path(tmp_str)
        try:
            download_kwargs: dict[str, object] = {
                "url": drive_url,
                "output": str(tmp_dir),
                "quiet": True,
                "use_cookies": False,
            }
            if "remaining_ok" in inspect.signature(gdown.download_folder).parameters:
                download_kwargs["remaining_ok"] = True

            downloaded = gdown.download_folder(**download_kwargs)
        except Exception as exc:
            raise RuntimeError(
                "Gagal mendownload folder Google Drive. Pastikan link benar dan izin folder "
                f"diatur ke 'Anyone with the link'. Detail: {exc}"
            ) from exc

        if downloaded is None:
            raise RuntimeError(
                "Gagal mendownload folder Google Drive (tidak ada data yang dikembalikan). "
                "Pastikan link folder benar dan dapat diakses publik."
            )

        all_images = [
            p
            for p in tmp_dir.rglob("*")
            if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS
        ]

        if not all_images:
            raise RuntimeError(
                "Tidak ditemukan file foto (.jpg/.jpeg/.png) di folder Google Drive tersebut."
            )

        selected = random.sample(all_images, k=min(MAX_PHOTOS, len(all_images)))

        copied_photos: list[Path] = []
        used_names: set[str] = set()
        for idx, src in enumerate(selected, start=1):
            dest_name = src.name
            if dest_name.lower() in used_names:
                dest_name = f"{src.stem}_{idx}{src.suffix}"
            used_names.add(dest_name.lower())

            dest = ASET_DIR / dest_name
            shutil.copy2(src, dest)
            copied_photos.append(dest)

    return copied_photos


def normalize_image_for_ffmpeg(image_path: Path, work_dir: Path) -> Path:
    """Perbaiki orientasi EXIF jika ada agar foto vertikal dari HP tidak miring saat dirender."""
    if Image is None or ImageOps is None:
        return image_path

    try:
        with Image.open(image_path) as img:
            exif = img.getexif()
            orientation = exif.get(274, 1) if exif else 1
            if orientation == 1:
                return image_path

            transposed = ImageOps.exif_transpose(img)
            out_path = work_dir / f"{image_path.stem}_oriented.png"
            transposed.save(out_path, format="PNG")
            return out_path
    except Exception:
        return image_path


def render_ken_burns_video(
    ffmpeg_path: str,
    image_path: Path,
    audio_path: Path,
    output_path: Path,
) -> None:
    """Render 1 foto menjadi video vertikal 9:16 (1080x1920), 15 detik, slow zoom-in,
    background blur tanpa distorsi, dan audio acak 15 detik + fade out 1 detik."""
    total_frames = VIDEO_DURATION * VIDEO_FPS
    fade_out_start = VIDEO_DURATION - AUDIO_FADE_OUT_DURATION

    # Supersample 2x (2160x3840) sebelum zoompan agar pergerakan zoom-in halus dan tidak patah-patah.
    super_w = VIDEO_WIDTH * 2
    super_h = VIDEO_HEIGHT * 2

    filter_complex = (
        f"[0:v]setsar=1,split=2[bg_src][fg_src];"
        f"[bg_src]scale={super_w}:{super_h}:force_original_aspect_ratio=increase,"
        f"crop={super_w}:{super_h},format=yuv420p,gblur=sigma=35,setsar=1[bg];"
        f"[fg_src]scale={super_w}:{super_h}:force_original_aspect_ratio=decrease,"
        f"format=rgba,setsar=1[fg];"
        f"[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,setsar=1,"
        f"zoompan=z='1+{ZOOM_INCREMENT}*on/{total_frames}':"
        f"x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':"
        f"d={total_frames}:s={VIDEO_WIDTH}x{VIDEO_HEIGHT}:fps={VIDEO_FPS},"
        f"format=yuv420p[v];"
        f"[1:a]atrim=0:{VIDEO_DURATION},asetpts=PTS-STARTPTS,"
        f"afade=t=out:st={fade_out_start}:d={AUDIO_FADE_OUT_DURATION}[a]"
    )

    with tempfile.TemporaryDirectory(prefix="posting_misi_render_") as render_tmp:
        src_image = normalize_image_for_ffmpeg(image_path, Path(render_tmp))

        cmd = [
            ffmpeg_path,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(src_image),
            "-stream_loop",
            "-1",
            "-i",
            str(audio_path),
            "-filter_complex",
            filter_complex,
            "-map",
            "[v]",
            "-map",
            "[a]",
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-t",
            str(VIDEO_DURATION),
            "-movflags",
            "+faststart",
            str(output_path),
        ]

        result = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if result.returncode != 0 or not output_path.exists():
            err_detail = (result.stderr or result.stdout or "").strip()
            raise RuntimeError(
                f"FFmpeg gagal merender '{output_path.name}' dari '{image_path.name}'. "
                f"Detail: {err_detail or 'Exit code ' + str(result.returncode)}"
            )


def save_caption(caption: str) -> Path:
    """Simpan caption/hashtag ke aset/caption.txt (UTF-8)."""
    caption_path = ASET_DIR / "caption.txt"
    caption_path.write_text(caption + "\n", encoding="utf-8")
    return caption_path


def format_size(path: Path) -> str:
    """Format ukuran file agar mudah dibaca di ringkasan terminal."""
    size = path.stat().st_size
    if size >= 1024 * 1024:
        return f"{size / (1024 * 1024):.2f} MB"
    if size >= 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size} B"


def main() -> int:
    configure_console()

    try:
        drive_url, caption = prompt_user_inputs()
        ffmpeg_path, audio_files = check_prerequisites()

        print("\n[1/4] Membersihkan folder aset/...")
        prepare_aset_dir()

        print("[2/4] Mendownload foto dari Google Drive & memilih secara acak...")
        selected_photos = download_and_select_photos(drive_url)

        print(f"[3/4] Merender {len(selected_photos)} video vertikal 9:16 (15 detik)...")
        rendered_videos: list[tuple[Path, str]] = []
        for idx, photo_path in enumerate(selected_photos, start=1):
            audio_path = random.choice(audio_files)
            video_path = ASET_DIR / f"video_{idx}.mp4"
            print(f"      - Merender {video_path.name} (audio: {audio_path.name})...")
            render_ken_burns_video(ffmpeg_path, photo_path, audio_path, video_path)
            rendered_videos.append((video_path, audio_path.name))

        print("[4/4] Menyimpan hashtag ke aset/caption.txt...")
        caption_path = save_caption(caption)

    except KeyboardInterrupt:
        print("\n[DIBATALKAN] Proses dihentikan oleh pengguna.")
        return 130
    except Exception as exc:
        print(f"\n[GAGAL] {exc}")
        return 1

    saved_files: list[Path] = [*selected_photos, *(v for v, _ in rendered_videos), caption_path]

    print("\n=== SELESAI ===")
    print(f"Status : BERHASIL ({len(saved_files)} file tersimpan di folder aset/)")
    print("Daftar file di aset/:")
    for file_path in saved_files:
        print(f"  - {file_path.name} ({format_size(file_path)})")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
