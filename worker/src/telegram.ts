const TELEGRAM_API_BASE = "https://api.telegram.org";

export const BOT_COMMANDS = [
  { command: "buat", description: "Generate foto, video 9:16 & hashtag" },
  { command: "status", description: "Cek status render & riwayat terakhir" },
  { command: "audio", description: "Lihat daftar musik MP3 di folder audio/" },
  { command: "id", description: "Cek Telegram User ID Anda" },
  { command: "batal", description: "Batalkan proses input /buat" },
  { command: "help", description: "Panduan semua perintah bot" },
] as const;

export const HELP_TEXT =
  "👋 <b>Generator Konten Harian (Cloud 24/7)</b>\n\n" +
  "<b>Cara Pakai (2 Langkah — Paling Mudah):</b>\n" +
  "1. Ketik /buat (atau langsung tempel <b>link folder Google Drive</b>)\n" +
  "2. Setelah bot meminta hashtag, kirim <b>hashtag</b>-nya\n\n" +
  "<i>Tips: Mengirim link + hashtag sekaligus dalam 1 pesan juga tetap didukung.</i>\n\n" +
  "<b>Daftar Perintah:</b>\n" +
  "• /buat — Mulai buat konten (kirim link Drive → kirim hashtag)\n" +
  "• /status — Cek status render &amp; riwayat job terakhir\n" +
  "• /audio — Lihat daftar musik MP3 di repo <code>audio/</code>\n" +
  "• /id — Cek Telegram User ID Anda\n" +
  "• /batal — Batalkan proses input yang sedang berjalan\n" +
  "• /help — Tampilkan panduan ini";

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
): Promise<number | null> {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
  };
  if (parseMode) {
    payload.parse_mode = parseMode;
  }
  const result = await callTelegramApi<{ message_id?: number }>(token, "sendMessage", payload);
  return typeof result?.message_id === "number" ? result.message_id : null;
}

export async function safeEditTelegramMessage(
  token: string,
  chatId: string | number,
  messageId: number | null,
  text: string,
): Promise<void> {
  if (!messageId) {
    return;
  }
  try {
    await callTelegramApi(token, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "telegram editMessageText failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
