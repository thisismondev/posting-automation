import { isUserAuthorized } from "./auth.ts";
import {
  clearUserSession,
  countActiveJobs,
  createJob,
  getLatestJob,
  getUserSession,
  updateJobResult,
  upsertUserSession,
} from "./db.ts";
import { listRepoAudioFiles, triggerRenderWorkflow } from "./github.ts";
import {
  escapeHtml,
  extractDriveUrlAndOptionalHashtag,
  formatBytes,
  formatDuration,
  hasDriveUrl,
  stripBuatPrefix,
  validateHashtag,
} from "./parser.ts";
import { HELP_TEXT, safeEditTelegramMessage, sendTelegramMessage } from "./telegram.ts";
import type { JobFileMeta, TelegramUpdate, WorkerEnv } from "./types.ts";

function extractCommand(text: string): string | null {
  const match = /^\/([a-zA-Z0-9_]+)(?:@\w+)?\b/.exec(text.trim());
  return match ? match[1].toLowerCase() : null;
}

async function promptForHashtag(
  env: WorkerEnv,
  userId: string,
  chatId: string,
  driveUrl: string,
  replaced = false,
): Promise<void> {
  await upsertUserSession(env.DB, {
    userId,
    chatId,
    state: "ASK_HASHTAG",
    pendingDriveUrl: driveUrl,
  });

  const prefix = replaced ? "🔄 Link Google Drive diperbarui!" : "🏷️ Link Google Drive diterima!";
  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    `${prefix}\n` +
      "Sekarang masukkan <b>hashtag</b>-nya (contoh: <code>#JagaIndonesia #KawalDataKopdes</code>):\n" +
      "<i>(Ketik /batal jika ingin membatalkan)</i>",
    "HTML",
  );
}

async function enqueueRenderJob(
  env: WorkerEnv,
  userId: string,
  chatId: string,
  driveUrl: string,
  hashtag: string,
): Promise<void> {
  await clearUserSession(env.DB, userId);

  const statusMessageId = await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    "⏳ Diterima! Memicu mesin render GitHub Actions (cold start ~20–45 detik)...",
  );

  const jobId = crypto.randomUUID();
  await createJob(env.DB, {
    id: jobId,
    userId,
    chatId,
    statusMessageId,
    driveUrl,
    hashtag,
  });

  try {
    await triggerRenderWorkflow(env, jobId);
    console.log(
      JSON.stringify({
        message: "github workflow dispatched",
        job_id: jobId,
      }),
    );
  } catch (error) {
    const errMessage = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        message: "github workflow dispatch failed",
        job_id: jobId,
        error: errMessage,
      }),
    );
    await updateJobResult(env.DB, {
      jobId,
      status: "failed",
      errorMessage: errMessage.slice(0, 1000),
    });
    await safeEditTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      statusMessageId,
      `❌ Gagal memicu GitHub Actions:\n${errMessage.slice(0, 500)}`,
    );
  }
}

async function handleStatusCommand(env: WorkerEnv, chatId: string): Promise<void> {
  const [activeCount, latest] = await Promise.all([
    countActiveJobs(env.DB),
    getLatestJob(env.DB),
  ]);

  const botState =
    activeCount > 0 ? `🟡 Sedang memproses (${activeCount} job aktif)` : "🟢 Siap (Idle)";

  let latestSection = "<b>Riwayat job terakhir:</b> belum ada job yang dijalankan.";
  if (latest) {
    const statusBadge =
      latest.status === "completed"
        ? "✅ Selesai"
        : latest.status === "failed"
          ? "❌ Gagal"
          : latest.status === "running"
            ? "⚙️ Sedang Render"
            : "⏳ Antre";

    let filesInfo = "";
    if (latest.files_json) {
      try {
        const parsed = JSON.parse(latest.files_json) as JobFileMeta[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          const lines = parsed.map((f) => `• ${f.name} (${f.size})`).join("\n");
          filesInfo = `\n<b>File hasil:</b>\n${escapeHtml(lines)}`;
        }
      } catch {
        // abaikan JSON rusak
      }
    }

    const durationLine =
      typeof latest.elapsed_seconds === "number"
        ? `\n• Durasi: <b>${formatDuration(latest.elapsed_seconds)}</b>`
        : "";

    const errorLine = latest.error_message
      ? `\n• Error: <code>${escapeHtml(latest.error_message.slice(0, 200))}</code>`
      : "";

    latestSection =
      `<b>Job terakhir:</b>\n` +
      `• Status: ${statusBadge}${durationLine}${errorLine}\n` +
      `• Diperbarui: <code>${escapeHtml(latest.updated_at)}</code>` +
      filesInfo;
  }

  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    `📊 <b>Status Bot (Cloudflare Workers)</b>\n• Kondisi: ${botState}\n\n${latestSection}`,
    "HTML",
  );
}

async function handleAudioCommand(env: WorkerEnv, chatId: string): Promise<void> {
  try {
    const audioFiles = await listRepoAudioFiles(env);
    if (audioFiles.length === 0) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "⚠️ Folder audio/ di repository belum memiliki file .mp3.",
      );
      return;
    }

    const lines = audioFiles
      .map((item, idx) => `${idx + 1}. ${item.name} (${formatBytes(item.size)})`)
      .join("\n");

    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `🎵 <b>Daftar Audio MP3 di Repo (${audioFiles.length} file):</b>\n\n${escapeHtml(lines)}`,
      "HTML",
    );
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `⚠️ ${errMsg}`);
  }
}

export async function handleTelegramUpdate(update: TelegramUpdate, env: WorkerEnv): Promise<void> {
  const message = update.message;
  if (!message || !message.text) {
    return;
  }

  const text = message.text.trim();
  const chatId = String(message.chat.id);
  const userId = message.from ? String(message.from.id) : "";
  const command = extractCommand(text);

  // /id tetap bisa dipakai sebelum whitelist diisi
  if (command === "id" && message.from) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `🆔 Telegram User ID Anda: <code>${message.from.id}</code>\n\n` +
        "Pastikan angka tersebut terdaftar di secret <code>ALLOWED_USER_IDS</code> Cloudflare Worker.",
      "HTML",
    );
    return;
  }

  if (!isUserAuthorized(message.from?.id, env.ALLOWED_USER_IDS)) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "⛔ Maaf, akun Anda tidak memiliki izin untuk memakai bot ini.",
    );
    return;
  }

  if (command === "start" || command === "help") {
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, HELP_TEXT, "HTML");
    return;
  }

  if (command === "status") {
    await handleStatusCommand(env, chatId);
    return;
  }

  if (command === "audio") {
    await handleAudioCommand(env, chatId);
    return;
  }

  if (command === "batal") {
    const removed = await clearUserSession(env.DB, userId);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      removed ? "❌ Proses input dibatalkan." : "ℹ️ Tidak ada proses input yang sedang berjalan.",
    );
    return;
  }

  if (command === "buat" || command === "generate") {
    const rest = stripBuatPrefix(text);
    if (rest) {
      try {
        const { driveUrl, hashtag } = extractDriveUrlAndOptionalHashtag(rest);
        if (hashtag) {
          await enqueueRenderJob(env, userId, chatId, driveUrl, hashtag);
        } else {
          await promptForHashtag(env, userId, chatId, driveUrl);
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `⚠️ ${errMsg}`);
      }
      return;
    }

    await upsertUserSession(env.DB, {
      userId,
      chatId,
      state: "ASK_DRIVE_URL",
      pendingDriveUrl: null,
    });
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "📎 <b>Langkah 1/2:</b> Kirim <b>link folder Google Drive</b> yang ingin diproses.\n" +
        "<i>(Ketik /batal kapan saja untuk membatalkan)</i>",
      "HTML",
    );
    return;
  }

  // Perintah tidak dikenal
  if (command !== null) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "⚠️ Perintah tidak dikenali. Ketik /help untuk melihat daftar perintah.",
    );
    return;
  }

  // Pesan teks biasa: cek apakah sedang dalam wizard 2 langkah
  const session = await getUserSession(env.DB, userId);

  if (session?.state === "ASK_DRIVE_URL") {
    try {
      const { driveUrl, hashtag } = extractDriveUrlAndOptionalHashtag(text);
      if (hashtag) {
        await enqueueRenderJob(env, userId, chatId, driveUrl, hashtag);
      } else {
        await promptForHashtag(env, userId, chatId, driveUrl);
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        `⚠️ ${errMsg}\n\nSilakan kirim ulang link folder Google Drive, atau ketik /batal.`,
      );
    }
    return;
  }

  if (session?.state === "ASK_HASHTAG") {
    // Jika user mengirim link Google Drive baru, perbarui linknya
    if (hasDriveUrl(text)) {
      try {
        const { driveUrl, hashtag } = extractDriveUrlAndOptionalHashtag(text);
        if (hashtag) {
          await enqueueRenderJob(env, userId, chatId, driveUrl, hashtag);
        } else {
          await promptForHashtag(env, userId, chatId, driveUrl, true);
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        await sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          chatId,
          `⚠️ ${errMsg}\nSilakan kirim hashtag, atau ketik /batal.`,
        );
      }
      return;
    }

    let cleanHashtag: string;
    try {
      cleanHashtag = validateHashtag(text);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        `⚠️ ${errMsg}\nSilakan kirim hashtag atau ketik /batal.`,
      );
      return;
    }

    if (!session.pending_drive_url) {
      await clearUserSession(env.DB, userId);
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "⚠️ Sesi input tidak ditemukan. Silakan mulai ulang dengan /buat.",
      );
      return;
    }

    await enqueueRenderJob(env, userId, chatId, session.pending_drive_url, cleanHashtag);
    return;
  }

  // Tidak sedang wizard: mendukung langsung tempel link Google Drive tanpa /buat
  try {
    const { driveUrl, hashtag } = extractDriveUrlAndOptionalHashtag(text);
    if (hashtag) {
      await enqueueRenderJob(env, userId, chatId, driveUrl, hashtag);
    } else {
      await promptForHashtag(env, userId, chatId, driveUrl);
    }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `⚠️ ${errMsg}\n\nKetik /buat untuk memulai, atau langsung kirim link folder Google Drive.`,
    );
  }
}
