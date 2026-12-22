"""Telegram Bot lokal dengan menu perintah resmi dan mode /buat interaktif."""

from __future__ import annotations

import asyncio
import html
import logging
import re
from datetime import datetime
from pathlib import Path

from telegram import BotCommand, Message, Update
from telegram.constants import ChatAction, ParseMode
from telegram.error import TelegramError
from telegram.ext import (
    Application,
    CommandHandler,
    ContextTypes,
    ConversationHandler,
    MessageHandler,
    filters,
)

from src.config import (
    ASET_DIR,
    VIDEO_DURATION,
    VIDEO_HEIGHT,
    VIDEO_WIDTH,
    configure_console,
    format_duration,
    format_size,
    list_audio_files,
    load_bot_config,
)
from src.drive import validate_drive_url, validate_hashtag
from src.pipeline import check_prerequisites, generate_assets

DRIVE_URL_PATTERN = re.compile(r"https?://[^\s<>\"']*drive\.google\.com[^\s<>\"']*", re.IGNORECASE)
COMMAND_PREFIX_PATTERN = re.compile(r"^/(?:buat|generate)(?:@\w+)?\b\s*", re.IGNORECASE)
TELEGRAM_PHOTO_MAX_BYTES = int(9.5 * 1024 * 1024)  # Batas sendPhoto Telegram ~10 MB

ASK_DRIVE_URL, ASK_HASHTAG = range(2)

BOT_COMMANDS = [
    BotCommand("buat", "Generate foto, video 9:16 & hashtag"),
    BotCommand("status", "Cek status bot & hasil terakhir di aset/"),
    BotCommand("audio", "Lihat daftar musik MP3 di folder audio/"),
    BotCommand("id", "Cek Telegram User ID Anda"),
    BotCommand("batal", "Batalkan proses input /buat"),
    BotCommand("help", "Panduan semua perintah bot"),
]

HELP_TEXT = (
    "👋 <b>Generator Konten Harian</b>\n\n"
    "<b>Cara Pakai (2 Langkah — Paling Mudah):</b>\n"
    "1. Ketik /buat (atau langsung tempel <b>link folder Google Drive</b>)\n"
    "2. Setelah bot meminta hashtag, kirim <b>hashtag</b>-nya\n\n"
    "<i>Tips: Mengirim link + hashtag sekaligus dalam 1 pesan juga tetap didukung.</i>\n\n"
    "<b>Daftar Perintah:</b>\n"
    "• /buat — Mulai buat konten (kirim link Drive → kirim hashtag)\n"
    "• /status — Cek status render &amp; isi folder <code>aset/</code> terakhir\n"
    "• /audio — Lihat daftar musik MP3 di folder <code>audio/</code>\n"
    "• /id — Cek Telegram User ID Anda\n"
    "• /batal — Batalkan proses input yang sedang berjalan\n"
    "• /help — Tampilkan panduan ini"
)

logging.basicConfig(
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    level=logging.INFO,
)
logging.getLogger("httpx").setLevel(logging.WARNING)
logger = logging.getLogger("posting_misi.bot")

RENDER_LOCK = asyncio.Lock()


def extract_drive_url_and_optional_hashtag(raw_text: str) -> tuple[str, str | None]:
    """Ekstrak link folder Google Drive dan hashtag opsional (untuk wizard langkah 1)."""
    text = raw_text.strip()
    match = DRIVE_URL_PATTERN.search(text)
    if not match:
        raise ValueError(
            "Link folder Google Drive tidak valid. Kirim link seperti:\n"
            "https://drive.google.com/drive/folders/xxxxx"
        )

    raw_url = match.group(0).rstrip(".,;)")
    drive_url = validate_drive_url(raw_url)

    remaining = " ".join((text[: match.start()] + " " + text[match.end() :]).split())
    return drive_url, (validate_hashtag(remaining) if remaining else None)


def is_authorized(update: Update, allowed_user_ids: set[int]) -> bool:
    """Cek apakah pengirim termasuk dalam whitelist ALLOWED_USER_IDS."""
    if not allowed_user_ids:
        return True
    user = update.effective_user
    return user is not None and user.id in allowed_user_ids


async def reject_if_unauthorized(update: Update, context: ContextTypes.DEFAULT_TYPE) -> bool:
    """Balas pesan penolakan jika user tidak diizinkan. Return True jika ditolak."""
    allowed_ids: set[int] = context.bot_data["allowed_user_ids"]
    if is_authorized(update, allowed_ids):
        return False
    if update.message:
        await update.message.reply_text("⛔ Maaf, akun Anda tidak memiliki izin untuk memakai bot ini.")
    return True


async def safe_edit_text(message: Message, text: str) -> None:
    """Update pesan status Telegram tanpa gagal jika teks sama atau kena rate-limit."""
    try:
        await message.edit_text(text)
    except TelegramError:
        pass


async def safe_chat_action(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
    action: ChatAction,
) -> None:
    if not update.effective_chat:
        return
    try:
        await context.bot.send_chat_action(chat_id=update.effective_chat.id, action=action)
    except TelegramError:
        pass


async def send_photo_or_document(message: Message, photo_path: Path, caption: str) -> None:
    """Kirim foto sebagai media Telegram; fallback ke dokumen jika ukuran > ~9.5 MB."""
    if photo_path.stat().st_size <= TELEGRAM_PHOTO_MAX_BYTES:
        try:
            with photo_path.open("rb") as fh:
                await message.reply_photo(
                    photo=fh,
                    caption=caption,
                    read_timeout=120,
                    write_timeout=120,
                )
            return
        except TelegramError as exc:
            logger.warning(
                "Gagal sendPhoto untuk %s (%s), fallback ke sendDocument.",
                photo_path.name,
                exc,
            )

    with photo_path.open("rb") as fh:
        await message.reply_document(
            document=fh,
            filename=photo_path.name,
            caption=f"{caption} (file asli)",
            read_timeout=120,
            write_timeout=120,
        )


async def execute_generation(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
    drive_url: str,
    hashtag: str,
) -> None:
    """Jalankan pipeline generate_assets() secara async + antrean lalu kirim hasil ke Telegram."""
    if not update.message:
        return

    if RENDER_LOCK.locked():
        status_msg = await update.message.reply_text(
            "⏳ Sedang ada proses render lain yang berjalan. Permintaan Anda masuk antrean..."
        )
    else:
        status_msg = await update.message.reply_text("⏳ Memulai proses generate konten...")

    loop = asyncio.get_running_loop()
    last_status = {"text": ""}

    def on_progress(step_text: str) -> None:
        cleaned = step_text.strip()
        logger.info("Progress: %s", cleaned)
        formatted = f"⏳ {cleaned}"
        if formatted == last_status["text"]:
            return
        last_status["text"] = formatted
        asyncio.run_coroutine_threadsafe(safe_edit_text(status_msg, formatted), loop)

    try:
        async with RENDER_LOCK:
            await safe_edit_text(status_msg, "⏳ Memulai proses generate konten...")
            await safe_chat_action(update, context, ChatAction.TYPING)

            result = await asyncio.to_thread(generate_assets, drive_url, hashtag, on_progress)

            await safe_edit_text(
                status_msg,
                "📤 Render selesai! Mengirim foto, video, dan hashtag ke Telegram...",
            )

            total_photos = len(result.photos)
            for idx, photo_path in enumerate(result.photos, start=1):
                await safe_chat_action(update, context, ChatAction.UPLOAD_PHOTO)
                await send_photo_or_document(
                    update.message,
                    photo_path,
                    caption=f"Foto {idx}/{total_photos} ({photo_path.name})",
                )

            total_videos = len(result.videos)
            for idx, (video_path, _audio_name) in enumerate(result.videos, start=1):
                await safe_chat_action(update, context, ChatAction.UPLOAD_VIDEO)
                with video_path.open("rb") as fh:
                    await update.message.reply_video(
                        video=fh,
                        filename=video_path.name,
                        caption=f"Video {idx}/{total_videos} ({video_path.name})",
                        width=VIDEO_WIDTH,
                        height=VIDEO_HEIGHT,
                        duration=VIDEO_DURATION,
                        supports_streaming=True,
                        read_timeout=180,
                        write_timeout=180,
                    )

            # Kirim 1 pesan hashtag terpisah (tap-to-copy di HP)
            await update.message.reply_text(
                f"<code>{html.escape(result.hashtag)}</code>",
                parse_mode=ParseMode.HTML,
            )

            file_lines = "\n".join(
                f"• {p.name} ({format_size(p)})" for p in result.saved_files
            )
            summary_text = (
                f"✅ <b>Selesai!</b>\n"
                f"Waktu generate: <b>{format_duration(result.elapsed_seconds)}</b> "
                f"(selesai {result.finished_at})\n\n"
                f"<b>File tersimpan di aset/:</b>\n"
                f"{html.escape(file_lines)}"
            )
            await update.message.reply_text(summary_text, parse_mode=ParseMode.HTML)
            await safe_edit_text(status_msg, "✅ Proses generate & pengiriman selesai.")

    except Exception as exc:
        logger.exception("Gagal memproses permintaan Telegram")
        await safe_edit_text(status_msg, f"❌ Gagal: {exc}")


async def cmd_help(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.message or await reject_if_unauthorized(update, context):
        return
    await update.message.reply_text(HELP_TEXT, parse_mode=ParseMode.HTML)


async def cmd_id(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.message or not update.effective_user:
        return
    user = update.effective_user
    await update.message.reply_text(
        f"🆔 Telegram User ID Anda: <code>{user.id}</code>\n\n"
        "Salin angka tersebut ke <code>ALLOWED_USER_IDS</code> di file <code>.env</code> "
        "lalu restart <code>python main.py bot</code> agar bot khusus untuk akun Anda.",
        parse_mode=ParseMode.HTML,
    )


async def cmd_status(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.message or await reject_if_unauthorized(update, context):
        return

    bot_state = "🟡 Sedang merender video..." if RENDER_LOCK.locked() else "🟢 Siap (Idle)"
    audio_count = len(list_audio_files())

    aset_files = (
        sorted(p for p in ASET_DIR.iterdir() if p.is_file())
        if ASET_DIR.exists() and ASET_DIR.is_dir()
        else []
    )
    if aset_files:
        latest_mtime = max(p.stat().st_mtime for p in aset_files)
        updated_str = datetime.fromtimestamp(latest_mtime).strftime("%d-%m-%Y %H:%M:%S")
        file_lines = "\n".join(f"• {p.name} ({format_size(p)})" for p in aset_files)
        aset_section = (
            f"<b>Isi folder aset/ terakhir</b> ({updated_str}):\n"
            f"{html.escape(file_lines)}"
        )
    else:
        aset_section = "<b>Folder aset/:</b> masih kosong."

    await update.message.reply_text(
        f"📊 <b>Status Bot</b>\n"
        f"• Kondisi: {bot_state}\n"
        f"• Stok musik MP3: <b>{audio_count}</b> file\n\n"
        f"{aset_section}",
        parse_mode=ParseMode.HTML,
    )


async def cmd_audio(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.message or await reject_if_unauthorized(update, context):
        return

    audio_files = list_audio_files()
    if not audio_files:
        await update.message.reply_text("⚠️ Folder audio/ belum memiliki file .mp3.")
        return

    lines = "\n".join(
        f"{idx}. {p.name} ({format_size(p)})" for idx, p in enumerate(audio_files, start=1)
    )
    await update.message.reply_text(
        f"🎵 <b>Daftar Audio MP3 ({len(audio_files)} file):</b>\n\n"
        f"{html.escape(lines)}",
        parse_mode=ParseMode.HTML,
    )


async def prompt_for_hashtag(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
    drive_url: str,
    *,
    replaced: bool = False,
) -> int:
    """Simpan link Drive sementara lalu minta pengguna mengirim hashtag di pesan berikutnya."""
    if context.user_data is not None:
        context.user_data["pending_drive_url"] = drive_url

    if update.message:
        prefix = "🔄 Link Google Drive diperbarui!" if replaced else "🏷️ Link Google Drive diterima!"
        await update.message.reply_text(
            f"{prefix}\n"
            "Sekarang masukkan <b>hashtag</b>-nya (contoh: <code>#JagaIndonesia #KawalDataKopdes</code>):\n"
            "<i>(Ketik /batal jika ingin membatalkan)</i>",
            parse_mode=ParseMode.HTML,
        )
    return ASK_HASHTAG


async def cmd_buat_entry(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    """Entry point perintah /buat (dan /generate): 2 langkah (link Drive -> hashtag)."""
    if not update.message or not update.message.text:
        return ConversationHandler.END
    if await reject_if_unauthorized(update, context):
        return ConversationHandler.END

    rest = COMMAND_PREFIX_PATTERN.sub("", update.message.text.strip(), count=1).strip()
    if rest:
        try:
            drive_url, optional_hashtag = extract_drive_url_and_optional_hashtag(rest)
        except ValueError as exc:
            await update.message.reply_text(f"⚠️ {exc}")
            return ConversationHandler.END

        if optional_hashtag:
            await execute_generation(update, context, drive_url, optional_hashtag)
            return ConversationHandler.END

        return await prompt_for_hashtag(update, context, drive_url)

    if context.user_data is not None:
        context.user_data.pop("pending_drive_url", None)

    await update.message.reply_text(
        "📎 <b>Langkah 1/2:</b> Kirim <b>link folder Google Drive</b> yang ingin diproses.\n"
        "<i>(Ketik /batal kapan saja untuk membatalkan)</i>",
        parse_mode=ParseMode.HTML,
    )
    return ASK_DRIVE_URL


async def handle_direct_entry(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    """Entry point saat pengguna langsung mengirim link Google Drive tanpa ketik /buat."""
    if not update.message or not update.message.text:
        return ConversationHandler.END
    if await reject_if_unauthorized(update, context):
        return ConversationHandler.END

    try:
        drive_url, optional_hashtag = extract_drive_url_and_optional_hashtag(update.message.text)
    except ValueError as exc:
        await update.message.reply_text(
            f"⚠️ {exc}\n\nKetik /buat untuk memulai, atau langsung kirim link folder Google Drive."
        )
        return ConversationHandler.END

    if optional_hashtag:
        await execute_generation(update, context, drive_url, optional_hashtag)
        return ConversationHandler.END

    return await prompt_for_hashtag(update, context, drive_url)


async def wizard_receive_drive_url(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    if not update.message or not update.message.text:
        return ASK_DRIVE_URL

    try:
        drive_url, optional_hashtag = extract_drive_url_and_optional_hashtag(update.message.text)
    except ValueError as exc:
        await update.message.reply_text(
            f"⚠️ {exc}\n\nSilakan kirim ulang link folder Google Drive, atau ketik /batal."
        )
        return ASK_DRIVE_URL

    if optional_hashtag:
        await execute_generation(update, context, drive_url, optional_hashtag)
        return ConversationHandler.END

    return await prompt_for_hashtag(update, context, drive_url)


async def wizard_receive_hashtag(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    if not update.message or not update.message.text:
        return ASK_HASHTAG

    # Jika pengguna ternyata mengirim link Google Drive baru, perbarui linknya (bukan dijadikan hashtag)
    if DRIVE_URL_PATTERN.search(update.message.text):
        try:
            new_url, optional_hashtag = extract_drive_url_and_optional_hashtag(update.message.text)
        except ValueError as exc:
            await update.message.reply_text(
                f"⚠️ {exc}\nSilakan kirim hashtag, atau ketik /batal."
            )
            return ASK_HASHTAG

        if optional_hashtag:
            if context.user_data is not None:
                context.user_data.pop("pending_drive_url", None)
            await execute_generation(update, context, new_url, optional_hashtag)
            return ConversationHandler.END

        return await prompt_for_hashtag(update, context, new_url, replaced=True)

    try:
        hashtag = validate_hashtag(update.message.text)
    except ValueError as exc:
        await update.message.reply_text(f"⚠️ {exc}\nSilakan kirim hashtag atau ketik /batal.")
        return ASK_HASHTAG

    drive_url = ""
    if context.user_data is not None:
        drive_url = str(context.user_data.pop("pending_drive_url", ""))

    if not drive_url:
        await update.message.reply_text("⚠️ Sesi input tidak ditemukan. Silakan mulai ulang dengan /buat.")
        return ConversationHandler.END

    await execute_generation(update, context, drive_url, hashtag)
    return ConversationHandler.END


async def wizard_cancel(update: Update, context: ContextTypes.DEFAULT_TYPE) -> int:
    if context.user_data is not None:
        context.user_data.pop("pending_drive_url", None)
    if update.message:
        await update.message.reply_text("❌ Proses input dibatalkan.")
    return ConversationHandler.END


async def cmd_cancel_idle(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.message or await reject_if_unauthorized(update, context):
        return
    await update.message.reply_text("ℹ️ Tidak ada proses input yang sedang berjalan.")


async def post_init(application: Application) -> None:
    """Daftarkan menu perintah '/' resmi agar muncul di tombol Menu Telegram."""
    try:
        await application.bot.set_my_commands(BOT_COMMANDS)
        logger.info("Menu perintah Telegram (%d perintah) berhasil didaftarkan.", len(BOT_COMMANDS))
    except TelegramError as exc:
        logger.warning("Gagal mendaftarkan menu perintah Telegram: %s", exc)


def run_bot() -> int:
    """Jalankan Telegram Bot lokal (long-polling)."""
    configure_console()

    try:
        config = load_bot_config()
        check_prerequisites()
    except Exception as exc:
        print(f"[GAGAL] {exc}")
        return 1

    if config.allowed_user_ids:
        ids_str = ", ".join(str(i) for i in sorted(config.allowed_user_ids))
        print(f"Whitelist aktif untuk User ID: {ids_str}")
    else:
        print(
            "[PERINGATAN] ALLOWED_USER_IDS di .env masih kosong (semua pengguna bisa chat bot).\n"
            "             Kirim /id ke bot di Telegram untuk melihat User ID Anda, lalu isi di .env."
        )

    app = (
        Application.builder()
        .token(config.token)
        .concurrent_updates(True)
        .post_init(post_init)
        .build()
    )
    app.bot_data["allowed_user_ids"] = config.allowed_user_ids

    buat_conversation = ConversationHandler(
        entry_points=[
            CommandHandler(["buat", "generate"], cmd_buat_entry),
            MessageHandler(filters.TEXT & ~filters.COMMAND, handle_direct_entry),
        ],
        states={
            ASK_DRIVE_URL: [
                MessageHandler(filters.TEXT & ~filters.COMMAND, wizard_receive_drive_url)
            ],
            ASK_HASHTAG: [
                MessageHandler(filters.TEXT & ~filters.COMMAND, wizard_receive_hashtag)
            ],
        },
        fallbacks=[CommandHandler("batal", wizard_cancel)],
    )

    app.add_handler(CommandHandler(["start", "help"], cmd_help))
    app.add_handler(CommandHandler("id", cmd_id))
    app.add_handler(CommandHandler("status", cmd_status))
    app.add_handler(CommandHandler("audio", cmd_audio))
    app.add_handler(buat_conversation)
    app.add_handler(CommandHandler("batal", cmd_cancel_idle))

    print("Bot Telegram lokal aktif! Menunggu pesan... (Tekan Ctrl+C untuk berhenti)")
    try:
        app.run_polling(allowed_updates=Update.ALL_TYPES)
    except KeyboardInterrupt:
        print("\nBot dihentikan oleh pengguna.")
    return 0
