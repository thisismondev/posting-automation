"""Rendering video vertikal 9:16 (Ken Burns + blur background + audio fade out) via FFmpeg."""

from __future__ import annotations

import gc
import shutil
import subprocess
import tempfile
from pathlib import Path

from src.config import (
    AUDIO_FADE_OUT_DURATION,
    FFMPEG_CRF,
    FFMPEG_PRESET,
    FFMPEG_THREADS,
    VIDEO_DURATION,
    VIDEO_FPS,
    VIDEO_HEIGHT,
    VIDEO_WIDTH,
    ZOOM_INCREMENT,
    ZOOM_SUPERSAMPLE,
)

try:
    from PIL import Image, ImageFilter, ImageOps
except ImportError:
    Image = None  # type: ignore[assignment]
    ImageFilter = None  # type: ignore[assignment]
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


def compose_vertical_frame(
    image_path: Path,
    work_dir: Path,
    canvas_w: int,
    canvas_h: int,
) -> Path | None:
    """Pre-composite background blur + foto utama sekali saja via Pillow agar RAM/CPU FFmpeg hemat."""
    if Image is None or ImageOps is None or ImageFilter is None:
        return None

    try:
        with Image.open(image_path) as raw_img:
            # Kurangi pemakaian RAM untuk foto DSLR/HP beresolusi sangat besar
            if raw_img.format == "JPEG":
                raw_img.draft("RGB", (canvas_w * 2, canvas_h * 2))
            oriented = ImageOps.exif_transpose(raw_img).convert("RGB")
            max_dim = max(canvas_w, canvas_h) * 2
            if max(oriented.width, oriented.height) > max_dim:
                oriented.thumbnail((max_dim, max_dim), Image.Resampling.BILINEAR)

        blur_w = max(120, canvas_w // 4)
        blur_h = max(214, canvas_h // 4)
        bg_small = ImageOps.fit(oriented, (blur_w, blur_h), method=Image.Resampling.BILINEAR)
        bg_blurred = bg_small.filter(ImageFilter.GaussianBlur(radius=12))
        canvas = bg_blurred.resize((canvas_w, canvas_h), resample=Image.Resampling.BICUBIC)

        fg = ImageOps.contain(oriented, (canvas_w, canvas_h), method=Image.Resampling.LANCZOS)
        offset_x = (canvas_w - fg.width) // 2
        offset_y = (canvas_h - fg.height) // 2
        canvas.paste(fg, (offset_x, offset_y))

        out_path = work_dir / f"{image_path.stem}_frame.jpg"
        canvas.save(out_path, format="JPEG", quality=94)

        del oriented, bg_small, bg_blurred, fg, canvas
        gc.collect()
        return out_path
    except Exception:
        return None


def render_ken_burns_video(
    ffmpeg_path: str,
    image_path: Path,
    audio_path: Path,
    output_path: Path,
) -> None:
    """Render 1 foto menjadi video vertikal 9:16 (default 1080x1920), durasi 15 detik, slow zoom-in,
    background blur tanpa distorsi, dan audio acak 15 detik + fade out 1 detik."""
    total_frames = VIDEO_DURATION * VIDEO_FPS
    fade_out_start = max(0, VIDEO_DURATION - AUDIO_FADE_OUT_DURATION)

    super_w = max(VIDEO_WIDTH, (int(VIDEO_WIDTH * ZOOM_SUPERSAMPLE) // 2) * 2)
    super_h = max(VIDEO_HEIGHT, (int(VIDEO_HEIGHT * ZOOM_SUPERSAMPLE) // 2) * 2)

    audio_filter = f"[1:a]atrim=0:{VIDEO_DURATION},asetpts=PTS-STARTPTS"
    if AUDIO_FADE_OUT_DURATION > 0:
        audio_filter += f",afade=t=out:st={fade_out_start}:d={AUDIO_FADE_OUT_DURATION}"
    audio_filter += "[a]"

    with tempfile.TemporaryDirectory(prefix="posting_misi_render_") as render_tmp:
        tmp_dir = Path(render_tmp)
        composed = compose_vertical_frame(image_path, tmp_dir, super_w, super_h)

        if composed is not None:
            src_image = composed
            video_filter = (
                f"[0:v]setsar=1,"
                f"zoompan=z='1+{ZOOM_INCREMENT}*on/{total_frames}':"
                f"x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':"
                f"d={total_frames}:s={VIDEO_WIDTH}x{VIDEO_HEIGHT}:fps={VIDEO_FPS},"
                f"format=yuv420p[v]"
            )
        else:
            src_image = normalize_image_for_ffmpeg(image_path, tmp_dir)
            video_filter = (
                f"[0:v]setsar=1,split=2[bg_src][fg_src];"
                f"[bg_src]scale={super_w}:{super_h}:force_original_aspect_ratio=increase,"
                f"crop={super_w}:{super_h},format=yuv420p,gblur=sigma=26,setsar=1[bg];"
                f"[fg_src]scale={super_w}:{super_h}:force_original_aspect_ratio=decrease,"
                f"format=rgba,setsar=1[fg];"
                f"[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,setsar=1,"
                f"zoompan=z='1+{ZOOM_INCREMENT}*on/{total_frames}':"
                f"x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':"
                f"d={total_frames}:s={VIDEO_WIDTH}x{VIDEO_HEIGHT}:fps={VIDEO_FPS},"
                f"format=yuv420p[v]"
            )

        filter_complex = f"{video_filter};{audio_filter}"

        maxrate = "2500k" if VIDEO_WIDTH <= 720 else "4500k"
        bufsize = "5000k" if VIDEO_WIDTH <= 720 else "9000k"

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
            FFMPEG_PRESET,
            "-crf",
            str(FFMPEG_CRF),
            "-maxrate",
            maxrate,
            "-bufsize",
            bufsize,
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-t",
            str(VIDEO_DURATION),
            "-movflags",
            "+faststart",
        ]
        if FFMPEG_THREADS > 0:
            cmd.extend(["-threads", str(FFMPEG_THREADS)])
        cmd.append(str(output_path))

        result = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if result.returncode != 0 or not output_path.exists():
            err_detail = (result.stderr or result.stdout or "").strip()
            raise RuntimeError(
                f"FFmpeg gagal merender '{output_path.name}' dari '{image_path.name}'. "
                f"Detail: {err_detail or 'Exit code ' + str(result.returncode)}"
            )
