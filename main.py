"""Entry point tunggal untuk Posting Misi (bot Telegram, CLI terminal, dan cek environment)."""

from __future__ import annotations

import argparse
import sys

from src.config import (
    AUDIO_DIR,
    ENV_PATH,
    configure_console,
    list_audio_files,
    load_bot_config,
)


def run_check() -> int:
    """Periksa kesiapan seluruh dependensi, FFmpeg, audio, dan konfigurasi .env."""
    configure_console()
    print("=== Pengecekan Environment Posting Misi ===\n")

    ok_all = True

    def report(label: str, ok: bool, detail: str) -> None:
        nonlocal ok_all
        icon = "[OK]" if ok else "[FAIL]"
        print(f"  {icon:6} {label}: {detail}")
        if not ok:
            ok_all = False

    # 1. Python
    report("Python", True, f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")

    # 2. Library Python
    for mod_name, label, req_file in (
        ("gdown", "gdown", "requirements.txt"),
        ("PIL", "Pillow", "requirements.txt"),
        ("httpx", "httpx", "requirements.txt"),
        ("dotenv", "python-dotenv", "requirements.txt"),
        ("telegram", "python-telegram-bot", "requirements-local.txt"),
    ):
        try:
            mod = __import__(mod_name)
            version = getattr(mod, "__version__", "terpasang")
            report(label, True, str(version))
        except ImportError:
            report(label, False, f"belum terpasang (jalankan: pip install -r {req_file})")

    # 3. FFmpeg
    from src.video import find_ffmpeg

    try:
        ffmpeg_path = find_ffmpeg()
        report("FFmpeg", True, ffmpeg_path)
    except Exception as exc:
        report("FFmpeg", False, str(exc))

    # 4. Audio MP3
    audios = list_audio_files()
    if audios:
        report("Folder audio/", True, f"{len(audios)} file .mp3 ditemukan")
    else:
        report("Folder audio/", False, f"tidak ada file .mp3 di {AUDIO_DIR}")

    # 5. Konfigurasi .env untuk Telegram Bot
    if not ENV_PATH.exists():
        report("File .env", False, "belum ada (salin .env.example menjadi .env)")
    else:
        try:
            cfg = load_bot_config()
            if cfg.allowed_user_ids:
                ids = ", ".join(str(i) for i in sorted(cfg.allowed_user_ids))
                report("Konfigurasi Bot", True, f"token siap, whitelist User ID: {ids}")
            else:
                report(
                    "Konfigurasi Bot",
                    True,
                    "token siap (catatan: ALLOWED_USER_IDS kosong — kirim /id di Telegram untuk mengunci akses)",
                )
        except Exception as exc:
            report("Konfigurasi Bot", False, str(exc))

    print("\nHasil:", "SEMUA SIAP DIGUNAKAN." if ok_all else "ADA BAGIAN YANG PERLU DIPERBAIKI.")
    return 0 if ok_all else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python main.py",
        description="Otomasi pembuatan konten harian (foto + video vertikal 9:16 + hashtag).",
    )
    subparsers = parser.add_subparsers(dest="command", title="Perintah tersedia")

    subparsers.add_parser(
        "bot",
        help="Jalankan Telegram Bot lokal (kendali langsung dari chat Telegram)",
    )

    cli_parser = subparsers.add_parser(
        "cli",
        help="Jalankan generator lewat terminal (interaktif atau via flag --url & --hashtag)",
    )
    cli_parser.add_argument(
        "--url",
        dest="drive_url",
        default=None,
        help="Link folder Google Drive (opsional; jika kosong akan diminta interaktif)",
    )
    cli_parser.add_argument(
        "--hashtag",
        dest="hashtag",
        default=None,
        help="Hashtag konten (opsional; jika kosong akan diminta interaktif)",
    )

    subparsers.add_parser(
        "check",
        help="Cek kesiapan Python, library, FFmpeg, audio MP3, dan file .env",
    )

    return parser


def main(argv: list[str] | None = None) -> int:
    configure_console()
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "bot":
        from src.telegram_bot import run_bot

        return run_bot()

    if args.command == "cli":
        from src.pipeline import run_cli

        return run_cli(drive_url=args.drive_url, hashtag=args.hashtag)

    if args.command == "check":
        return run_check()

    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
