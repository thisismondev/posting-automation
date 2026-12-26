import { isUserAuthorized } from "./auth.ts";
import {
  clearUserSession,
  countActiveJobs,
  createJob,
  createPublishJob,
  deleteSocialAccount,
  expireStaleJobs,
  expireStalePublishJobs,
  getJobById,
  getLatestJob,
  getSocialAccount,
  getUserSession,
  listPublishJobsForRenderJob,
  listSocialAccounts,
  promoteWakingSessionToAskDrive,
  resetActiveJobs,
  setJobReportMessageId,
  updateJobResult,
  updatePublishJobResult,
  upsertUserSession,
} from "./db.ts";
import {
  createMetaOAuthLink,
  createThreadsOAuthLink,
  ensureFreshThreadsToken,
} from "./oauth.ts";
import {
  escapeHtml,
  extractDriveUrlAndOptionalHashtag,
  formatBytes,
  formatDuration,
  hasDriveUrl,
  validateHashtag,
} from "./parser.ts";
import {
  listRenderAudioFiles,
  pingRenderHealth,
  triggerPublishJob,
  triggerRenderJob,
} from "./renderer.ts";
import {
  ASK_DRIVE_READY_HTML,
  CALLBACK_CANCEL_FLOW,
  CALLBACK_CHECK_WAKE,
  CALLBACK_DISCONNECT_PREFIX,
  CALLBACK_PUBLISH_PREFIX,
  CALLBACK_REFRESH_THREADS,
  CALLBACK_RESET_ACTIVE_JOBS,
  CALLBACK_START_FLOW,
  CANCEL_BUTTON_MARKUP,
  HELP_TEXT,
  START_AGAIN_BUTTON_MARKUP,
  START_BUTTON_MARKUP,
  STATUS_ACTIVE_BUTTON_MARKUP,
  WAKE_WAIT_BUTTON_MARKUP,
  WELCOME_START_HTML,
  answerCallbackQuery,
  safeEditTelegramMessage,
  sendTelegramMessage,
} from "./telegram.ts";
import type {
  InlineKeyboardButton,
  InlineKeyboardMarkup,
  JobFileMeta,
  JobRow,
  MediaManifest,
  PublishJobRow,
  SocialProvider,
  TelegramCallbackQuery,
  TelegramUpdate,
  UserSessionRow,
  WorkerEnv,
} from "./types.ts";

const WAKE_STALE_MS = 3 * 60 * 1000;
const STALE_JOB_MINUTES = 15;
const WITA_OFFSET_MS = 8 * 60 * 60 * 1000;

export function formatWitaTimestamp(isoString: string): string {
  const parsedMs = Date.parse(isoString);
  if (!Number.isFinite(parsedMs)) {
    return isoString;
  }
  const wita = new Date(parsedMs + WITA_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${pad(wita.getUTCDate())}-${pad(wita.getUTCMonth() + 1)}-${wita.getUTCFullYear()} ` +
    `${pad(wita.getUTCHours())}:${pad(wita.getUTCMinutes())}:${pad(wita.getUTCSeconds())} WITA`
  );
}

const PROVIDER_LABELS: Record<SocialProvider, string> = {
  facebook_page: "📘 Facebook Page",
  instagram: "📸 Instagram",
  threads: "🧵 Threads",
};

const ALL_META_PROVIDERS: SocialProvider[] = ["facebook_page", "instagram", "threads"];

function isSocialProvider(value: string): value is SocialProvider {
  return value === "facebook_page" || value === "instagram" || value === "threads";
}

function parseUrlsJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

export function formatPublishLinksReport(publishJobs: PublishJobRow[]): string {
  const latestByProvider = new Map<SocialProvider, string[]>();
  for (const job of publishJobs) {
    if (job.status !== "published") continue;
    const urls = parseUrlsJson(job.remote_post_urls_json);
    if (urls.length > 0) {
      latestByProvider.set(job.provider, urls);
    }
  }

  const formatSlot = (provider: SocialProvider): string => {
    const urls = latestByProvider.get(provider);
    if (!urls || urls.length === 0) return "";
    return urls.join("\n");
  };

  const ig = formatSlot("instagram");
  const th = formatSlot("threads");
  const fb = formatSlot("facebook_page");

  return [
    `Instagram : ${ig}`,
    "Tiktok : ",
    `Threads : ${th}`,
    `Facebook : ${fb}`,
  ].join("\n");
}

export async function sendOrUpdatePublishLinksReport(
  env: WorkerEnv,
  renderJob: JobRow,
): Promise<void> {
  const publishJobs = await listPublishJobsForRenderJob(env.DB, renderJob.id);
  const hasAnyPublished = publishJobs.some(
    (j) => j.status === "published" && parseUrlsJson(j.remote_post_urls_json).length > 0,
  );
  if (!hasAnyPublished) {
    return;
  }

  const reportText = formatPublishLinksReport(publishJobs);
  if (renderJob.report_message_id) {
    const edited = await safeEditTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      renderJob.chat_id,
      renderJob.report_message_id,
      reportText,
      undefined,
      undefined,
      true,
    );
    if (edited) {
      return;
    }
  }

  const msgId = await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    renderJob.chat_id,
    reportText,
    undefined,
    undefined,
    true,
  );
  if (msgId) {
    await setJobReportMessageId(env.DB, renderJob.id, msgId);
  }
}

function extractCommand(text: string): string | null {
  const match = /^\/([a-zA-Z0-9_]+)(?:@\w+)?\b/.exec(text.trim());
  return match ? match[1].toLowerCase() : null;
}

async function editOrSendHtml(
  token: string,
  chatId: string,
  messageId: number | null,
  text: string,
  replyMarkup?: typeof START_BUTTON_MARKUP,
): Promise<void> {
  const edited = await safeEditTelegramMessage(token, chatId, messageId, text, "HTML", replyMarkup);
  if (!edited) {
    await sendTelegramMessage(token, chatId, text, "HTML", replyMarkup);
  }
}

export async function notifySessionRenderReady(
  env: WorkerEnv,
  session: Pick<UserSessionRow, "user_id" | "chat_id" | "wake_message_id">,
): Promise<boolean> {
  const promoted = await promoteWakingSessionToAskDrive(env.DB, session.user_id);
  if (!promoted) {
    return false;
  }

  await editOrSendHtml(
    env.TELEGRAM_BOT_TOKEN,
    session.chat_id,
    session.wake_message_id,
    ASK_DRIVE_READY_HTML,
    CANCEL_BUTTON_MARKUP,
  );
  return true;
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
    wakeMessageId: null,
  });

  const prefix = replaced ? "🔄 Link Google Drive diperbarui!" : "🏷️ Link Google Drive diterima!";
  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    `${prefix}\n\n` +
      "<b>Langkah 2/2:</b> Masukkan <b>hashtag</b>-nya (contoh: <code>#JagaIndonesia #KawalDataKopdes</code>):",
    "HTML",
    CANCEL_BUTTON_MARKUP,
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

  await expireStaleJobs(env.DB, STALE_JOB_MINUTES);
  const activeCount = await countActiveJobs(env.DB);
  if (activeCount > 0) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `⏳ <b>Tidak dapat menambah job baru</b> karena masih ada ${activeCount} job yang sedang diproses.\n` +
        "Mohon tunggu hingga selesai sebelum memulai job berikutnya.\n\n" +
        "<i>Jika job terasa macet, tekan tombol di bawah untuk mereset.</i>",
      "HTML",
      STATUS_ACTIVE_BUTTON_MARKUP,
    );
    return;
  }

  const statusMessageId = await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    "⏳ Mengirim permintaan ke mesin render...",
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

  const dispatchResult = await triggerRenderJob(env, jobId);

  if (dispatchResult.status === "accepted") {
    console.log(
      JSON.stringify({
        message: "render job dispatched",
        job_id: jobId,
        queue_position: dispatchResult.queuePosition,
      }),
    );
    const statusText =
      dispatchResult.queuePosition > 0
        ? `⏳ Job masuk antrean mesin render (posisi #${dispatchResult.queuePosition}). Akan diproses otomatis...`
        : "⚙️ Job diterima mesin render! Memulai proses generate...";
    await safeEditTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, statusMessageId, statusText);
    return;
  }

  if (dispatchResult.status === "cold_start_pending") {
    console.log(
      JSON.stringify({
        message: "render job queued during cold start",
        job_id: jobId,
      }),
    );
    await safeEditTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      statusMessageId,
      "⏳ Mesin render sempat idle dan sedang dibangunkan ulang...\n" +
        "Job sudah tersimpan dan akan otomatis diproses begitu mesin aktif.",
    );
    return;
  }

  console.error(
    JSON.stringify({
      message: "render job dispatch failed",
      job_id: jobId,
      error: dispatchResult.message,
    }),
  );
  await updateJobResult(env.DB, {
    jobId,
    status: "failed",
    errorMessage: dispatchResult.message.slice(0, 1000),
  });
  await editOrSendHtml(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    statusMessageId,
    `❌ <b>Gagal mengirim job ke mesin render:</b>\n<code>${escapeHtml(dispatchResult.message.slice(0, 500))}</code>`,
    START_AGAIN_BUTTON_MARKUP,
  );
}

async function handleStatusCommand(env: WorkerEnv, chatId: string): Promise<void> {
  await expireStaleJobs(env.DB, STALE_JOB_MINUTES);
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
      ? `\n• Error: <code>${escapeHtml(latest.error_message.slice(0, 250))}</code>`
      : "";

    latestSection =
      `<b>Job terakhir:</b>\n` +
      `• Status: ${statusBadge}${durationLine}${errorLine}\n` +
      `• Diperbarui: <code>${escapeHtml(formatWitaTimestamp(latest.updated_at))}</code>` +
      filesInfo;
  }

  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    `📊 <b>Status Bot (Cloudflare + Render)</b>\n• Kondisi: ${botState}\n\n${latestSection}`,
    "HTML",
    activeCount > 0 ? STATUS_ACTIVE_BUTTON_MARKUP : START_BUTTON_MARKUP,
  );
}

async function handleAudioCommand(env: WorkerEnv, chatId: string): Promise<void> {
  const result = await listRenderAudioFiles(env);
  if (result.status === "sleeping") {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "😴 <b>Mesin render sedang dalam mode idle.</b>\n" +
        "Tekan tombol <b>🚀 Start</b> dulu untuk membangunkannya, lalu coba /audio lagi.",
      "HTML",
      START_BUTTON_MARKUP,
    );
    return;
  }

  if (result.status === "error") {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `⚠️ ${escapeHtml(result.message)}`,
      "HTML",
      START_BUTTON_MARKUP,
    );
    return;
  }

  if (result.files.length === 0) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "⚠️ Folder audio/ di mesin render belum memiliki file .mp3.",
      "HTML",
      START_BUTTON_MARKUP,
    );
    return;
  }

  const lines = result.files
    .map((item, idx) => `${idx + 1}. ${item.name} (${formatBytes(item.size)})`)
    .join("\n");

  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    `🎵 <b>Daftar Audio MP3 (${result.files.length} file):</b>\n\n${escapeHtml(lines)}`,
    "HTML",
    START_BUTTON_MARKUP,
  );
}

async function handleStartWakeFlow(
  env: WorkerEnv,
  callbackQuery: TelegramCallbackQuery,
): Promise<void> {
  const userId = String(callbackQuery.from.id);
  const chatId = String(callbackQuery.message?.chat.id ?? callbackQuery.from.id);

  await expireStaleJobs(env.DB, STALE_JOB_MINUTES);
  const activeCount = await countActiveJobs(env.DB);
  if (activeCount > 0) {
    await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "⏳ Masih ada job yang sedang berjalan!",
    );
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `⏳ <b>Masih ada ${activeCount} job yang sedang diproses.</b>\n` +
        "Mohon tunggu sampai selesai sebelum membuat job baru.\n\n" +
        "<i>Gunakan /status untuk memantau, atau tekan tombol di bawah jika job macet.</i>",
      "HTML",
      STATUS_ACTIVE_BUTTON_MARKUP,
    );
    return;
  }

  await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Membangunkan mesin render...");

  const wakeMsgId = await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    "⏳ <b>Membangunkan mesin render dari mode idle...</b>\n" +
      "Mohon tunggu sebentar (~30–50 detik jika sedang tidur).",
    "HTML",
    CANCEL_BUTTON_MARKUP,
  );

  await upsertUserSession(env.DB, {
    userId,
    chatId,
    state: "WAKING_RENDER",
    pendingDriveUrl: null,
    wakeMessageId: wakeMsgId,
  });

  const wakeResult = await pingRenderHealth(env);

  if (wakeResult.status === "ready") {
    await notifySessionRenderReady(env, {
      user_id: userId,
      chat_id: chatId,
      wake_message_id: wakeMsgId,
    });
    return;
  }

  if (wakeResult.status === "waking") {
    await editOrSendHtml(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      wakeMsgId,
      "⏳ <b>Mesin render masih dalam proses booting (cold start)...</b>\n" +
        "Notifikasi siap akan muncul otomatis begitu mesin aktif.",
      WAKE_WAIT_BUTTON_MARKUP,
    );
    return;
  }

  await clearUserSession(env.DB, userId);
  await editOrSendHtml(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    wakeMsgId,
    `❌ <b>Gagal membangunkan mesin render:</b>\n<code>${escapeHtml(wakeResult.message)}</code>\n\n` +
      "Silakan tekan <b>🚀 Start</b> untuk mencoba lagi.",
    START_BUTTON_MARKUP,
  );
}

async function handleCheckWakeCallback(
  env: WorkerEnv,
  callbackQuery: TelegramCallbackQuery,
): Promise<void> {
  const userId = String(callbackQuery.from.id);
  const session = await getUserSession(env.DB, userId);

  if (!session || session.state !== "WAKING_RENDER") {
    await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "Sesi tidak sedang menunggu mesin render.",
    );
    return;
  }

  const wakeResult = await pingRenderHealth(env, 10_000);
  if (wakeResult.status === "ready") {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "✅ Mesin sudah siap!");
    await notifySessionRenderReady(env, session);
    return;
  }

  if (wakeResult.status === "waking") {
    await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "⏳ Masih booting, mohon tunggu sebentar...",
    );
    return;
  }

  await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "❌ Gagal membangunkan mesin.");
  await clearUserSession(env.DB, userId);
  await editOrSendHtml(
    env.TELEGRAM_BOT_TOKEN,
    session.chat_id,
    session.wake_message_id,
    `❌ <b>Gagal membangunkan mesin render:</b>\n<code>${escapeHtml(wakeResult.message)}</code>\n\n` +
      "Silakan tekan <b>🚀 Start</b> untuk mencoba lagi.",
    START_BUTTON_MARKUP,
  );
}

async function handleCancelCallback(
  env: WorkerEnv,
  callbackQuery: TelegramCallbackQuery,
): Promise<void> {
  const userId = String(callbackQuery.from.id);
  const chatId = String(callbackQuery.message?.chat.id ?? callbackQuery.from.id);
  await clearUserSession(env.DB, userId);
  await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Dibatalkan.");
  await editOrSendHtml(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    callbackQuery.message?.message_id ?? null,
    "❌ Proses dibatalkan.\n\nTekan tombol <b>🚀 Start</b> kapan saja untuk memulai lagi.",
    START_BUTTON_MARKUP,
  );
}

async function handleResetActiveJobsCallback(
  env: WorkerEnv,
  callbackQuery: TelegramCallbackQuery,
): Promise<void> {
  const userId = String(callbackQuery.from.id);
  const chatId = String(callbackQuery.message?.chat.id ?? callbackQuery.from.id);
  const resetCount = await resetActiveJobs(env.DB);
  await clearUserSession(env.DB, userId);
  await answerCallbackQuery(
    env.TELEGRAM_BOT_TOKEN,
    callbackQuery.id,
    resetCount > 0 ? `✅ ${resetCount} job direset.` : "Tidak ada job aktif.",
  );
  const text =
    resetCount > 0
      ? `✅ <b>${resetCount} job aktif berhasil direset.</b>\nKondisi bot kini 🟢 <b>Siap (Idle)</b>.\n\nTekan tombol <b>🚀 Start</b> untuk membuat konten baru.`
      : "ℹ️ Tidak ada job aktif yang perlu direset.\nKondisi bot kini 🟢 <b>Siap (Idle)</b>.";
  await editOrSendHtml(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    callbackQuery.message?.message_id ?? null,
    text,
    START_BUTTON_MARKUP,
  );
}

async function handleConnectCommand(
  env: WorkerEnv,
  workerOrigin: string,
  userId: string,
  chatId: string,
): Promise<void> {
  const rows: InlineKeyboardButton[][] = [];
  const notes: string[] = [];

  if (env.META_APP_ID?.trim()) {
    const metaUrl = await createMetaOAuthLink(env, workerOrigin, userId, chatId);
    rows.push([{ text: "📘+📸 Hubungkan Facebook Page & Instagram", url: metaUrl }]);
  } else {
    notes.push("⚠️ <code>META_APP_ID</code> belum diatur di secret Cloudflare Worker.");
  }

  if (env.THREADS_APP_ID?.trim()) {
    const threadsUrl = await createThreadsOAuthLink(env, workerOrigin, userId, chatId);
    rows.push([{ text: "🧵 Hubungkan Threads", url: threadsUrl }]);
  } else {
    notes.push("⚠️ <code>THREADS_APP_ID</code> belum diatur di secret Cloudflare Worker.");
  }

  if (rows.length === 0) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "⚙️ <b>Koneksi Meta belum dikonfigurasi.</b>\n\n" +
        `${notes.join("\n")}\n\n` +
        "Atur secret <code>META_APP_ID</code>, <code>META_APP_SECRET</code>, <code>THREADS_APP_ID</code>, <code>THREADS_APP_SECRET</code>, dan <code>TOKEN_ENCRYPTION_KEY</code> di Cloudflare Worker terlebih dahulu.",
      "HTML",
    );
    return;
  }

  const noteBlock = notes.length > 0 ? `\n\n${notes.join("\n")}` : "";
  const markup: InlineKeyboardMarkup = { inline_keyboard: rows };
  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    "🔗 <b>Hubungkan Akun Media Sosial (OAuth Resmi)</b>\n\n" +
      "Pilih tombol di bawah untuk login &amp; memberi izin (link berlaku 10 menit):\n" +
      "• <b>Facebook Page + Instagram</b>: cukup 1x login (pastikan IG bertipe Business/Creator dan tertaut ke FB Page).\n" +
      "• <b>Threads</b>: login terpisah (pastikan akun sudah menerima undangan <i>Threads Testers</i> bila App di mode Development)." +
      noteBlock,
    "HTML",
    markup,
  );
}

async function buildAccountsStatusView(
  env: WorkerEnv,
): Promise<{ text: string; markup?: InlineKeyboardMarkup }> {
  const accounts = await listSocialAccounts(env.DB);
  const byProvider = new Map(accounts.map((acc) => [acc.provider, acc]));

  const lines: string[] = [];
  const disconnectRow: InlineKeyboardButton[] = [];
  let hasThreads = false;

  for (const provider of ALL_META_PROVIDERS) {
    const acc = byProvider.get(provider);
    if (!acc) {
      lines.push(`${PROVIDER_LABELS[provider]}: ⚪ Belum terhubung`);
      continue;
    }

    let expiryInfo = "Permanen";
    if (acc.expires_at) {
      const expMs = Date.parse(acc.expires_at);
      if (Number.isFinite(expMs)) {
        const daysLeft = Math.floor((expMs - Date.now()) / (24 * 60 * 60 * 1000));
        expiryInfo =
          daysLeft < 0
            ? "🔴 Kedaluwarsa — jalankan /connect ulang"
            : `aktif (~${daysLeft} hari lagi, s/d ${formatWitaTimestamp(acc.expires_at)})`;
      }
    }

    lines.push(
      `${PROVIDER_LABELS[provider]}: 🟢 <b>${escapeHtml(acc.account_name)}</b>\n` +
        `   └ Token: ${expiryInfo}`,
    );

    const shortLabel =
      provider === "facebook_page" ? "Putus FB" : provider === "instagram" ? "Putus IG" : "Putus Threads";
    disconnectRow.push({
      text: `🔌 ${shortLabel}`,
      callback_data: `${CALLBACK_DISCONNECT_PREFIX}${provider}`,
    });
    if (provider === "threads") {
      hasThreads = true;
    }
  }

  const keyboard: InlineKeyboardButton[][] = [];
  if (hasThreads) {
    keyboard.push([{ text: "🔄 Refresh Token Threads", callback_data: CALLBACK_REFRESH_THREADS }]);
  }
  if (disconnectRow.length > 0) {
    keyboard.push(disconnectRow);
  }

  const text =
    "🔐 <b>Status Koneksi Akun Meta</b>\n\n" +
    `${lines.join("\n")}\n\n` +
    "<i>Gunakan /connect untuk menghubungkan atau memperbarui otorisasi akun.</i>";

  return {
    text,
    markup: keyboard.length > 0 ? { inline_keyboard: keyboard } : undefined,
  };
}

async function handleAccountsCommand(env: WorkerEnv, chatId: string): Promise<void> {
  const view = await buildAccountsStatusView(env);
  await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, "HTML", view.markup);
}

async function handleDisconnectCallback(
  env: WorkerEnv,
  callbackQuery: TelegramCallbackQuery,
  rawProvider: string,
): Promise<void> {
  if (!isSocialProvider(rawProvider)) {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Platform tidak valid.");
    return;
  }
  const chatId = String(callbackQuery.message?.chat.id ?? callbackQuery.from.id);
  const removed = await deleteSocialAccount(env.DB, rawProvider);
  await answerCallbackQuery(
    env.TELEGRAM_BOT_TOKEN,
    callbackQuery.id,
    removed ? `✅ ${PROVIDER_LABELS[rawProvider]} diputuskan.` : "Akun memang belum terhubung.",
  );
  const view = await buildAccountsStatusView(env);
  await editOrSendHtml(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    callbackQuery.message?.message_id ?? null,
    view.text,
    view.markup,
  );
}

async function handleRefreshThreadsCallback(
  env: WorkerEnv,
  callbackQuery: TelegramCallbackQuery,
): Promise<void> {
  const chatId = String(callbackQuery.message?.chat.id ?? callbackQuery.from.id);
  const threadsAcc = await getSocialAccount(env.DB, "threads");
  if (!threadsAcc) {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Akun Threads belum terhubung.");
    return;
  }

  try {
    await ensureFreshThreadsToken(env, threadsAcc, true);
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "✅ Token Threads diperbarui!");
    const view = await buildAccountsStatusView(env);
    await editOrSendHtml(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      callbackQuery.message?.message_id ?? null,
      view.text,
      view.markup,
    );
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "❌ Gagal refresh token Threads.");
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `❌ <b>Gagal refresh token Threads:</b>\n<code>${escapeHtml(errMsg.slice(0, 400))}</code>\n\nSilakan jalankan /connect untuk login ulang.`,
      "HTML",
    );
  }
}

async function handlePublishCallback(
  env: WorkerEnv,
  callbackQuery: TelegramCallbackQuery,
  payloadStr: string,
): Promise<void> {
  const chatId = String(callbackQuery.message?.chat.id ?? callbackQuery.from.id);
  const sepIdx = payloadStr.indexOf(":");
  if (sepIdx <= 0) {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Data publish tidak valid.");
    return;
  }

  const renderJobId = payloadStr.slice(0, sepIdx);
  const targetRaw = payloadStr.slice(sepIdx + 1);
  const requestedProviders: SocialProvider[] =
    targetRaw === "all"
      ? [...ALL_META_PROVIDERS]
      : isSocialProvider(targetRaw)
        ? [targetRaw]
        : [];

  if (requestedProviders.length === 0) {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Target platform tidak dikenal.");
    return;
  }

  const renderJob = await getJobById(env.DB, renderJobId);
  if (!renderJob || renderJob.status !== "completed") {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Job tidak ditemukan / belum selesai.");
    return;
  }

  let manifest: MediaManifest | null = null;
  if (renderJob.media_manifest_json) {
    try {
      manifest = JSON.parse(renderJob.media_manifest_json) as MediaManifest;
    } catch {
      manifest = null;
    }
  }

  if (!manifest || (manifest.photos.length === 0 && manifest.videos.length === 0)) {
    await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "⚠️ Media R2 tidak tersedia untuk job ini.",
    );
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "⚠️ <b>File media R2 tidak ditemukan untuk job ini</b> (mungkin R2 belum aktif saat render atau sudah kedaluwarsa 24 jam).\n" +
        "Silakan generate ulang dengan tombol <b>🚀 Start</b>.",
      "HTML",
      START_BUTTON_MARKUP,
    );
    return;
  }

  await expireStalePublishJobs(env.DB, STALE_JOB_MINUTES);
  const [connectedAccounts, existingPublishJobs] = await Promise.all([
    listSocialAccounts(env.DB),
    listPublishJobsForRenderJob(env.DB, renderJobId),
  ]);
  const accountByProvider = new Map(connectedAccounts.map((a) => [a.provider, a]));

  const toDispatch: SocialProvider[] = [];
  const skippedNotes: string[] = [];

  for (const provider of requestedProviders) {
    if (!accountByProvider.has(provider)) {
      skippedNotes.push(`• ${PROVIDER_LABELS[provider]}: belum terhubung (jalankan /connect)`);
      continue;
    }
    const alreadyPublished = existingPublishJobs.some(
      (pj) => pj.provider === provider && pj.status === "published",
    );
    if (alreadyPublished) {
      skippedNotes.push(`• ${PROVIDER_LABELS[provider]}: sudah pernah dipublish`);
      continue;
    }
    const alreadyActive = existingPublishJobs.some(
      (pj) => pj.provider === provider && (pj.status === "queued" || pj.status === "publishing"),
    );
    if (alreadyActive) {
      skippedNotes.push(`• ${PROVIDER_LABELS[provider]}: sedang dalam proses publish`);
      continue;
    }
    toDispatch.push(provider);
  }

  if (toDispatch.length === 0) {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Tidak ada target baru untuk dipublish.");
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `ℹ️ <b>Tidak ada platform yang perlu dipublish:</b>\n${skippedNotes.join("\n")}`,
      "HTML",
    );
    return;
  }

  await answerCallbackQuery(
    env.TELEGRAM_BOT_TOKEN,
    callbackQuery.id,
    `📤 Memulai publish ke ${toDispatch.length} platform...`,
  );

  const dispatchedLabels: string[] = [];
  const failedDispatches: string[] = [];

  for (const provider of toDispatch) {
    const publishJobId = crypto.randomUUID();
    await createPublishJob(env.DB, {
      id: publishJobId,
      renderJobId,
      provider,
    });

    const dispatchRes = await triggerPublishJob(env, publishJobId);
    if (dispatchRes.status === "accepted") {
      dispatchedLabels.push(`• ${PROVIDER_LABELS[provider]}: ⚙️ sedang diproses`);
    } else if (dispatchRes.status === "cold_start_pending") {
      dispatchedLabels.push(
        `• ${PROVIDER_LABELS[provider]}: ⏳ mesin render sedang dibangunkan (otomatis jalan setelah bangun)`,
      );
    } else {
      await updatePublishJobResult(env.DB, {
        publishJobId,
        status: "failed",
        errorMessage: dispatchRes.message.slice(0, 500),
      });
      failedDispatches.push(`• ${PROVIDER_LABELS[provider]}: ❌ ${escapeHtml(dispatchRes.message.slice(0, 200))}`);
    }
  }

  const sections: string[] = [];
  if (dispatchedLabels.length > 0) {
    sections.push(`📤 <b>Memproses publish ke Meta:</b>\n${dispatchedLabels.join("\n")}`);
  }
  if (skippedNotes.length > 0) {
    sections.push(`ℹ️ <b>Dilewati:</b>\n${skippedNotes.join("\n")}`);
  }
  if (failedDispatches.length > 0) {
    sections.push(`❌ <b>Gagal kirim ke mesin render:</b>\n${failedDispatches.join("\n")}`);
  }

  await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, sections.join("\n\n"), "HTML");
}

async function handleCallbackQuery(
  callbackQuery: TelegramCallbackQuery,
  env: WorkerEnv,
): Promise<void> {
  if (!isUserAuthorized(callbackQuery.from.id, env.ALLOWED_USER_IDS)) {
    await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "⛔ Akun Anda tidak memiliki izin.",
    );
    return;
  }

  const data = callbackQuery.data ?? "";
  if (data === CALLBACK_START_FLOW) {
    await handleStartWakeFlow(env, callbackQuery);
    return;
  }
  if (data === CALLBACK_CHECK_WAKE) {
    await handleCheckWakeCallback(env, callbackQuery);
    return;
  }
  if (data === CALLBACK_CANCEL_FLOW) {
    await handleCancelCallback(env, callbackQuery);
    return;
  }
  if (data === CALLBACK_RESET_ACTIVE_JOBS) {
    await handleResetActiveJobsCallback(env, callbackQuery);
    return;
  }
  if (data === CALLBACK_REFRESH_THREADS) {
    await handleRefreshThreadsCallback(env, callbackQuery);
    return;
  }
  if (data.startsWith(CALLBACK_DISCONNECT_PREFIX)) {
    await handleDisconnectCallback(env, callbackQuery, data.slice(CALLBACK_DISCONNECT_PREFIX.length));
    return;
  }
  if (data.startsWith(CALLBACK_PUBLISH_PREFIX)) {
    await handlePublishCallback(env, callbackQuery, data.slice(CALLBACK_PUBLISH_PREFIX.length));
    return;
  }

  await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id);
}

export async function handleTelegramUpdate(
  update: TelegramUpdate,
  env: WorkerEnv,
  workerOrigin = "https://posting-misi-bot.raqhib-ataillah.workers.dev",
): Promise<void> {
  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, env);
    return;
  }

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

  if (command === "start") {
    await clearUserSession(env.DB, userId);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      WELCOME_START_HTML,
      "HTML",
      START_BUTTON_MARKUP,
    );
    return;
  }

  if (command === "help") {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      HELP_TEXT,
      "HTML",
      START_BUTTON_MARKUP,
    );
    return;
  }

  if (command === "status") {
    await handleStatusCommand(env, chatId);
    return;
  }

  if (command === "connect") {
    await handleConnectCommand(env, workerOrigin, userId, chatId);
    return;
  }

  if (command === "accounts") {
    await handleAccountsCommand(env, chatId);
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
      removed
        ? "❌ Proses dibatalkan.\n\nTekan tombol <b>🚀 Start</b> kapan saja untuk memulai lagi."
        : "ℹ️ Tidak ada proses yang sedang berjalan.",
      "HTML",
      START_BUTTON_MARKUP,
    );
    return;
  }

  const session = await getUserSession(env.DB, userId);

  // Tidak sedang dalam sesi aktif: hilangkan input teks bebas, wajib lewat tombol Start
  if (!session) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "👆 Tekan tombol <b>🚀 Start</b> terlebih dahulu untuk membangunkan mesin render sebelum mengirim link Google Drive.",
      "HTML",
      START_BUTTON_MARKUP,
    );
    return;
  }

  // Perintah slash tidak dikenal di tengah sesi
  if (command !== null) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "⚠️ Perintah tidak dikenali. Lanjutkan input saat ini atau tekan <b>❌ Batal</b>.",
      "HTML",
      CANCEL_BUTTON_MARKUP,
    );
    return;
  }

  if (session.state === "WAKING_RENDER") {
    const updatedMs = Date.parse(session.updated_at);
    const isStale = Number.isFinite(updatedMs) && Date.now() - updatedMs > WAKE_STALE_MS;
    if (isStale) {
      await clearUserSession(env.DB, userId);
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "⚠️ Mesin render tidak merespons setelah 3 menit.\nSilakan tekan tombol <b>🚀 Start</b> untuk mencoba lagi.",
        "HTML",
        START_BUTTON_MARKUP,
      );
      return;
    }

    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "⏳ Mesin render masih sedang dibangunkan. Mohon tunggu sampai muncul notifikasi siap ya.",
      "HTML",
      WAKE_WAIT_BUTTON_MARKUP,
    );
    return;
  }

  if (session.state === "ASK_DRIVE_URL") {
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
        `⚠️ ${escapeHtml(errMsg)}\n\nSilakan kirim ulang <b>link folder Google Drive</b>, atau tekan <b>❌ Batal</b>.`,
        "HTML",
        CANCEL_BUTTON_MARKUP,
      );
    }
    return;
  }

  if (session.state === "ASK_HASHTAG") {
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
          `⚠️ ${escapeHtml(errMsg)}\nSilakan kirim hashtag, atau tekan <b>❌ Batal</b>.`,
          "HTML",
          CANCEL_BUTTON_MARKUP,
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
        `⚠️ ${escapeHtml(errMsg)}\nSilakan kirim hashtag atau tekan <b>❌ Batal</b>.`,
        "HTML",
        CANCEL_BUTTON_MARKUP,
      );
      return;
    }

    if (!session.pending_drive_url) {
      await clearUserSession(env.DB, userId);
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "⚠️ Sesi input tidak ditemukan. Silakan mulai ulang dengan tombol <b>🚀 Start</b>.",
        "HTML",
        START_BUTTON_MARKUP,
      );
      return;
    }

    await enqueueRenderJob(env, userId, chatId, session.pending_drive_url, cleanHashtag);
  }
}
