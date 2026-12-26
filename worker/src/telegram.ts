import type { InlineKeyboardMarkup } from "./types.ts";

const TELEGRAM_API_BASE = "https://api.telegram.org";

export const CALLBACK_START_FLOW = "start_render_flow";
export const CALLBACK_CHECK_WAKE = "check_render_wake";
export const CALLBACK_CANCEL_FLOW = "cancel_flow";
export const CALLBACK_RESET_ACTIVE_JOBS = "reset_active_jobs";
export const CALLBACK_PUBLISH_PREFIX = "pub:";
export const CALLBACK_DISCONNECT_PREFIX = "disc:";
export const CALLBACK_REFRESH_THREADS = "refresh_threads";

export function buildPublishMarkup(jobId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [{ text: "📤 Publish Semua (FB + IG + Threads)", callback_data: `${CALLBACK_PUBLISH_PREFIX}${jobId}:all` }],
      [
        { text: "📘 FB Page", callback_data: `${CALLBACK_PUBLISH_PREFIX}${jobId}:facebook_page` },
        { text: "📸 Instagram", callback_data: `${CALLBACK_PUBLISH_PREFIX}${jobId}:instagram` },
        { text: "🧵 Threads", callback_data: `${CALLBACK_PUBLISH_PREFIX}${jobId}:threads` },
      ],
      [{ text: "🚀 Start Lagi", callback_data: CALLBACK_START_FLOW }],
    ],
  };
}

export const START_BUTTON_MARKUP: InlineKeyboardMarkup = {
  inline_keyboard: [[{ text: "🚀 Start", callback_data: CALLBACK_START_FLOW }]],
};

export const START_AGAIN_BUTTON_MARKUP: InlineKeyboardMarkup = {
  inline_keyboard: [[{ text: "🚀 Start Lagi", callback_data: CALLBACK_START_FLOW }]],
};

export const CANCEL_BUTTON_MARKUP: InlineKeyboardMarkup = {
  inline_keyboard: [[{ text: "❌ Batal", callback_data: CALLBACK_CANCEL_FLOW }]],
};

export const STATUS_ACTIVE_BUTTON_MARKUP: InlineKeyboardMarkup = {
  inline_keyboard: [
    [{ text: "🧹 Reset Job Macet", callback_data: CALLBACK_RESET_ACTIVE_JOBS }],
    [{ text: "🚀 Start", callback_data: CALLBACK_START_FLOW }],
  ],
};

export const WAKE_WAIT_BUTTON_MARKUP: InlineKeyboardMarkup = {
  inline_keyboard: [
    [
      { text: "🔄 Cek Status Bangun", callback_data: CALLBACK_CHECK_WAKE },
      { text: "❌ Batal", callback_data: CALLBACK_CANCEL_FLOW },
    ],
  ],
};

export const WELCOME_START_HTML =
  "👋 <b>Generator Konten Harian</b>\n\n" +
  "Tekan tombol <b>🚀 Start</b> di bawah untuk membangunkan mesin render terlebih dahulu.\n" +
  "Setelah mesin siap, bot akan meminta <b>link folder Google Drive</b> lalu <b>hashtag</b>.";

export const HELP_TEXT =
  "👋 <b>Generator Konten Harian (Cloud 24/7)</b>\n\n" +
  "<b>Cara Pakai:</b>\n" +
  "1. Tekan tombol <b>🚀 Start</b> untuk membangunkan mesin render dari mode idle\n" +
  "2. Setelah muncul notifikasi <b>Mesin siap</b>, kirim <b>link folder Google Drive</b>\n" +
  "3. Kirim <b>hashtag</b> → foto, video 9:16, dan hashtag langsung dikirim ke sini\n\n" +
  "<b>Menu Perintah:</b>\n" +
  "• /start — Tampilkan tombol Start\n" +
  "• /connect — Hubungkan akun Facebook Page, Instagram &amp; Threads\n" +
  "• /accounts — Cek status koneksi &amp; token akun medsos\n" +
  "• /status — Cek status render &amp; riwayat job terakhir\n" +
  "• /audio — Lihat daftar musik MP3 di mesin render\n" +
  "• /id — Cek Telegram User ID Anda\n" +
  "• /batal — Batalkan proses yang sedang berjalan\n" +
  "• /help — Tampilkan panduan ini";

export const ASK_DRIVE_READY_HTML =
  "✅ <b>Mesin render sudah bangun &amp; siap!</b>\n\n" +
  "📎 <b>Langkah 1/2:</b> Kirim <b>link folder Google Drive</b> yang ingin diproses.\n" +
  "<i>(Contoh: https://drive.google.com/drive/folders/xxxxx)</i>";

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

async function callTelegramApi<T>(
  token: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<T | null> {
  const response = await fetch(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = (await response.json()) as TelegramApiResponse<T>;
  if (!response.ok || !data.ok) {
    throw new Error(
      `Telegram ${method} failed (${response.status}): ${data.description ?? "unknown error"}`,
    );
  }
  return data.result ?? null;
}

export async function sendTelegramMessage(
  token: string,
  chatId: string | number,
  text: string,
  parseMode?: "HTML",
  replyMarkup?: InlineKeyboardMarkup,
  disableWebPagePreview = false,
): Promise<number | null> {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
  };
  if (parseMode) {
    payload.parse_mode = parseMode;
  }
  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }
  if (disableWebPagePreview) {
    payload.disable_web_page_preview = true;
  }
  const result = await callTelegramApi<{ message_id?: number }>(token, "sendMessage", payload);
  return typeof result?.message_id === "number" ? result.message_id : null;
}

export async function safeEditTelegramMessage(
  token: string,
  chatId: string | number,
  messageId: number | null,
  text: string,
  parseMode?: "HTML",
  replyMarkup?: InlineKeyboardMarkup,
  disableWebPagePreview = false,
): Promise<boolean> {
  if (!messageId) {
    return false;
  }
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    message_id: messageId,
    text,
  };
  if (parseMode) {
    payload.parse_mode = parseMode;
  }
  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }
  if (disableWebPagePreview) {
    payload.disable_web_page_preview = true;
  }
  try {
    await callTelegramApi(token, "editMessageText", payload);
    return true;
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "telegram editMessageText failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return false;
  }
}

export async function answerCallbackQuery(
  token: string,
  callbackQueryId: string,
  text?: string,
): Promise<void> {
  const payload: Record<string, unknown> = {
    callback_query_id: callbackQueryId,
  };
  if (text) {
    payload.text = text;
  }
  try {
    await callTelegramApi(token, "answerCallbackQuery", payload);
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "telegram answerCallbackQuery failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
