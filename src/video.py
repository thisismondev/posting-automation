"""Rendering video vertikal 9:16 (Ken Burns + blur background + audio fade out) via FFmpeg."""

from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

from src.config import (
    AUDIO_FADE_OUT_DURATION,
    VIDEO_DURATION,
    VIDEO_FPS,
    VIDEO_HEIGHT,
    VIDEO_WIDTH,
    ZOOM_INCREMENT,
)

try:
    from PIL import Image, ImageOps
except ImportError:
    Image = None  # type: ignore[assignment]
    ImageOps = None  # type: ignore[assignment]


def find_ffmpeg() -> str:
    """Cari binary ffmpeg di PATH."""
    ffmpeg_path = shutil.which("ffmpeg")
    if not ffmpeg_path:
        raise RuntimeError(
            "FFmpeg tidak ditemukan di PATH. Install terlebih dahulu (contoh: "
            "winget install Gyan.FFmpeg), lalu buka ulang PowerShell."
        )
    return ffmpeg_path


def normalize_image_for_ffmpeg(image_path: Path, work_dir: Path) -> Path:
    """Perbaiki orientasi EXIF agar foto vertikal dari HP tidak miring saat dirender."""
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
    """Render 1 foto menjadi video vertikal 9:16 (1080x1920), durasi 15 detik, slow zoom-in,
    background blur tanpa distorsi, dan audio acak 15 detik + fade out 1 detik."""
    total_frames = VIDEO_DURATION * VIDEO_FPS
    fade_out_start = VIDEO_DURATION - AUDIO_FADE_OUT_DURATION

    # Supersample 1.5x (1620x2880) sebelum zoompan agar zoom-in tetap halus tapi ~44% lebih cepat.
    super_w = int(VIDEO_WIDTH * 1.5)
    super_h = int(VIDEO_HEIGHT * 1.5)

    filter_complex = (
        f"[0:v]setsar=1,split=2[bg_src][fg_src];"
        f"[bg_src]scale={super_w}:{super_h}:force_original_aspect_ratio=increase,"
        f"crop={super_w}:{super_h},format=yuv420p,gblur=sigma=26,setsar=1[bg];"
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
            "veryfast",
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
