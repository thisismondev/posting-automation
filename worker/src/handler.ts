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
  setJobPublishStatusMessageId,
  setJobReportMessageId,
  updateJobResult,
  updatePublishJobResult,
  upsertUserSession,
} from "./db.ts";
import {
  completeMetaOAuthFromParams,
  completeThreadsOAuthFromParams,
  completeTikTokOAuthFromParams,
  createMetaOAuthLink,
  createThreadsOAuthLink,
  createTikTokOAuthLink,
  ensureFreshThreadsToken,
  ensureFreshTikTokToken,
  getTikTokPostMode,
  parseOAuthCallbackUrl,
  resolveAllowedOAuthOrigins,
  resolveOAuthCallbackOrigin,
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
  resolveRenderBaseUrl,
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
  CALLBACK_REFRESH_TIKTOK,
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
  buildCopyReportMarkup,
  safeEditTelegramMessage,
  sendChatAction,
  sendTelegramMessage,
  setMessageReaction,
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
  tiktok: "🎵 TikTok",
};

const PROVIDER_SHORT_LABELS: Record<SocialProvider, string> = {
  facebook_page: "FB Page",
  instagram: "Instagram",
  threads: "Threads",
  tiktok: "TikTok",
};

const ALL_SOCIAL_PROVIDERS: SocialProvider[] = [
  "facebook_page",
  "instagram",
  "threads",
  "tiktok",
];

function formatInitialRenderStatusCard(step1Detail: string): string {
  return (
    "⚙️ <b>Memproses Konten...</b>  <code>(00:00)</code>\n\n" +
    `⏳ <b>1. Menyiapkan Mesin Render</b> — ${escapeHtml(step1Detail)}\n` +
    "○  <b>2. Google Drive</b> — Menunggu\n" +
    "○  <b>3. Kirim Foto &amp; Staging</b> — Menunggu\n" +
    "○  <b>4. Render &amp; Kirim Video</b> — Menunggu\n" +
    "○  <b>5. Finalisasi</b> — Menunggu"
  );
}

function isSocialProvider(value: string): value is SocialProvider {
  return (
    value === "facebook_page" ||
    value === "instagram" ||
    value === "threads" ||
    value === "tiktok"
  );
}

function parseUrlsJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is string => typeof item === "string" && /^https?:\/\//i.test(item.trim()),
    );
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
  const tk = formatSlot("tiktok");
  const th = formatSlot("threads");
  const fb = formatSlot("facebook_page");

  return [
    `Instagram : ${ig}`,
    `Tiktok : ${tk}`,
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
  const reportMarkup = buildCopyReportMarkup(reportText);
  if (renderJob.report_message_id) {
    const edited = await safeEditTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      renderJob.chat_id,
      renderJob.report_message_id,
      reportText,
      undefined,
      reportMarkup,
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
    reportMarkup,
    true,
  );
  if (msgId) {
    await setJobReportMessageId(env.DB, renderJob.id, msgId);
  }
}

export function formatPublishStatusCard(
  renderJobId: string,
  publishJobs: PublishJobRow[],
  extraNotes: string[] = [],
  updatedAtIso = new Date().toISOString(),
): { html: string; markup?: InlineKeyboardMarkup } {
  const latestByProvider = new Map<SocialProvider, PublishJobRow>();
  for (const pj of publishJobs) {
    latestByProvider.set(pj.provider, pj);
  }

  let activeCount = 0;
  let publishedCount = 0;
  let failedCount = 0;
  const statusLines: string[] = [];
  const errorLines: string[] = [];
  const failedProviders: SocialProvider[] = [];
  const remainingProviders: SocialProvider[] = [];

  for (const provider of ALL_SOCIAL_PROVIDERS) {
    const job = latestByProvider.get(provider);
    const label = PROVIDER_LABELS[provider];
    if (!job) {
      statusLines.push(`⚪ <b>${label}</b> — Belum dipilih`);
      remainingProviders.push(provider);
      continue;
    }

    if (job.status === "queued") {
      activeCount += 1;
      statusLines.push(`⏳ <b>${label}</b> — Menunggu antrean mesin render...`);
    } else if (job.status === "publishing") {
      activeCount += 1;
      statusLines.push(`⚙️ <b>${label}</b> — Sedang mengunggah &amp; memproses di server platform...`);
    } else if (job.status === "published") {
      publishedCount += 1;
      const urls = parseUrlsJson(job.remote_post_urls_json);
      if (urls.length > 0) {
        statusLines.push(
          `✅ <b>${label}</b> — Terbit! (<a href="${escapeHtml(urls[0])}">Buka Post</a>)`,
        );
      } else if (provider === "tiktok") {
        statusLines.push(
          `📥 <b>${label}</b> — Terkirim ke Inbox/Draft TikTok! <i>(Buka aplikasi TikTok di HP untuk posting)</i>`,
        );
      } else {
        statusLines.push(`✅ <b>${label}</b> — Terbit!`);
      }
    } else {
      failedCount += 1;
      failedProviders.push(provider);
      statusLines.push(`❌ <b>${label}</b> — Gagal`);
      const errDetail = (job.error_message ?? "Kesalahan tidak diketahui").slice(0, 350);
      errorLines.push(`• ${PROVIDER_SHORT_LABELS[provider]}: ${errDetail}`);
    }
  }

  const header =
    activeCount > 0
      ? "📤 <b>Status Publish ke Media Sosial</b>"
      : failedCount > 0
        ? "⚠️ <b>Status Publish (Ada yang Gagal)</b>"
        : publishedCount > 0
          ? "🎉 <b>Publish Selesai!</b>"
          : "📤 <b>Status Publish ke Media Sosial</b>";

  const sections: string[] = [
    `${header}\n<i>Diperbarui: ${escapeHtml(formatWitaTimestamp(updatedAtIso))}</i>`,
    statusLines.join("\n"),
  ];

  if (errorLines.length > 0) {
    sections.push(
      `<blockquote expandable><b>Detail Error:</b>\n${escapeHtml(errorLines.join("\n"))}</blockquote>`,
    );
  }

  if (extraNotes.length > 0) {
    sections.push(
      `<blockquote expandable><b>Catatan Dilewati:</b>\n${escapeHtml(extraNotes.join("\n"))}</blockquote>`,
    );
  }

  const keyboard: InlineKeyboardButton[][] = [];
  if (failedProviders.length > 0) {
    keyboard.push(
      failedProviders.map((provider) => ({
        text: `🔁 Coba Ulang ${PROVIDER_SHORT_LABELS[provider]}`,
        callback_data: `${CALLBACK_PUBLISH_PREFIX}${renderJobId}:${provider}`,
        style: "primary",
      })),
    );
  }

  if (activeCount === 0 && remainingProviders.length > 0) {
    keyboard.push(
      remainingProviders.map((provider) => ({
        text: `📤 ${PROVIDER_SHORT_LABELS[provider]}`,
        callback_data: `${CALLBACK_PUBLISH_PREFIX}${renderJobId}:${provider}`,
      })),
    );
  }

  if (activeCount === 0) {
    keyboard.push([
      { text: "🚀 Start Lagi", callback_data: CALLBACK_START_FLOW, style: "success" },
    ]);
  }

  return {
    html: sections.join("\n\n"),
    markup: keyboard.length > 0 ? { inline_keyboard: keyboard } : undefined,
  };
}

export async function syncPublishStatusCard(
  env: WorkerEnv,
  renderJob: JobRow,
  extraNotes: string[] = [],
): Promise<boolean> {
  const publishJobs = await listPublishJobsForRenderJob(env.DB, renderJob.id);
  const { html, markup } = formatPublishStatusCard(renderJob.id, publishJobs, extraNotes);

  if (renderJob.publish_status_message_id) {
    const edited = await safeEditTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      renderJob.chat_id,
      renderJob.publish_status_message_id,
      html,
      "HTML",
      markup,
      true,
    );
    if (edited) {
      return true;
    }
  }

  try {
    const msgId = await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      renderJob.chat_id,
      html,
      "HTML",
      markup,
      true,
    );
    if (msgId) {
      renderJob.publish_status_message_id = msgId;
      await setJobPublishStatusMessageId(env.DB, renderJob.id, msgId);
      return true;
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "syncPublishStatusCard send failed",
        render_job_id: renderJob.id,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return false;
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
  sourceMessageId?: number,
): Promise<void> {
  await setMessageReaction(env.TELEGRAM_BOT_TOKEN, chatId, sourceMessageId, "👀");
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
  sourceMessageId?: number,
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

  await setMessageReaction(env.TELEGRAM_BOT_TOKEN, chatId, sourceMessageId, "⚡");
  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");

  const statusMessageId = await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    formatInitialRenderStatusCard("Mengirim permintaan ke mesin render..."),
    "HTML",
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
    const stepDetail =
      dispatchResult.queuePosition > 0
        ? `Masuk antrean mesin render (posisi #${dispatchResult.queuePosition}), diproses otomatis...`
        : "Job diterima mesin render! Memulai proses generate...";
    await safeEditTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      statusMessageId,
      formatInitialRenderStatusCard(stepDetail),
      "HTML",
    );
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
      formatInitialRenderStatusCard(
        "Mesin render sempat idle dan sedang dibangunkan ulang (otomatis jalan setelah aktif)...",
      ),
      "HTML",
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
    "❌ <b>Gagal mengirim job ke mesin render</b>\n\n" +
      `<blockquote expandable><b>Detail Teknis:</b>\n${escapeHtml(dispatchResult.message.slice(0, 500))}</blockquote>`,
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
          filesInfo = `\n<blockquote expandable><b>File hasil (${parsed.length} file):</b>\n${escapeHtml(lines)}</blockquote>`;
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
      ? `\n<blockquote expandable><b>Detail Error:</b>\n${escapeHtml(latest.error_message.slice(0, 400))}</blockquote>`
      : "";

    latestSection =
      `<b>Job terakhir:</b>\n` +
      `• Status: ${statusBadge}${durationLine}\n` +
      `• Diperbarui: <code>${escapeHtml(formatWitaTimestamp(latest.updated_at))}</code>` +
      errorLine +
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
  const listBlock =
    result.files.length > 5
      ? `<blockquote expandable>${escapeHtml(lines)}</blockquote>`
      : escapeHtml(lines);

  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    `🎵 <b>Daftar Audio MP3 (${result.files.length} file):</b>\n\n${listBlock}`,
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
      true,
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
  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");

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

function formatConnectMessageHtml(
  proxyStatusLine: string | null,
  notes: string[],
): string {
  const statusBlock = proxyStatusLine ? `${proxyStatusLine}\n\n` : "";
  const noteBlock = notes.length > 0 ? `\n\n${notes.join("\n")}` : "";
  return (
    "🔗 <b>Hubungkan Akun Media Sosial (OAuth Resmi)</b>\n\n" +
    statusBlock +
    "Pilih tombol di bawah untuk login &amp; memberi izin (link berlaku 15 menit):\n" +
    "• <b>Facebook Page + Instagram</b>: cukup 1x login (pastikan IG bertipe Business/Creator dan tertaut ke FB Page).\n" +
    "• <b>Threads</b>: login terpisah (pastikan sudah menerima undangan <i>Threads Testers</i> bila App di mode Development).\n" +
    "• <b>TikTok</b>: login OAuth v2 resmi (tambahkan akun Anda di <i>Sandbox → Target Users</i> bila App TikTok masih Sandbox).\n\n" +
    "💡 <i>Cadangan: jika halaman callback browser gagal/timeout, salin URL dari address bar lalu tempel langsung ke chat ini.</i>" +
    noteBlock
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

  if (env.TIKTOK_CLIENT_KEY?.trim()) {
    const tiktokUrl = await createTikTokOAuthLink(env, workerOrigin, userId, chatId);
    rows.push([{ text: "🎵 Hubungkan TikTok", url: tiktokUrl }]);
  } else {
    notes.push("ℹ️ <code>TIKTOK_CLIENT_KEY</code> belum diatur di secret Cloudflare Worker.");
  }

  if (rows.length === 0) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      "⚙️ <b>Koneksi Akun Medsos belum dikonfigurasi.</b>\n\n" +
        `${notes.join("\n")}\n\n` +
        "Atur secret <code>META_APP_ID</code>, <code>META_APP_SECRET</code>, <code>THREADS_APP_ID</code>, <code>THREADS_APP_SECRET</code>, <code>TIKTOK_CLIENT_KEY</code>, <code>TIKTOK_CLIENT_SECRET</code>, dan <code>TOKEN_ENCRYPTION_KEY</code> di Cloudflare Worker terlebih dahulu.",
      "HTML",
    );
    return;
  }

  const callbackOrigin = resolveOAuthCallbackOrigin(env, workerOrigin);
  const renderBase = resolveRenderBaseUrl(env);
  const renderOrigin = renderBase ? new URL(renderBase).origin : null;
  const usingRenderProxy = Boolean(renderOrigin && callbackOrigin === renderOrigin);

  let proxyStatusLine: string | null = null;
  let shouldWaitForWarmup = false;

  if (usingRenderProxy) {
    const quickPing = await pingRenderHealth(env, 3_500);
    if (quickPing.status === "ready") {
      proxyStatusLine =
        "🟢 <b>Proxy callback Render: Siap</b> (klik <i>Izinkan</i> langsung selesai di browser).";
    } else if (quickPing.status === "waking") {
      proxyStatusLine =
        "⏳ <b>Proxy callback Render sedang dibangunkan (~30–45 detik)...</b>\n" +
        "Anda boleh langsung klik tombol di bawah atau tunggu sebentar sampai status berubah 🟢 Siap.";
      shouldWaitForWarmup = true;
    } else {
      proxyStatusLine =
        `⚠️ <b>Proxy callback Render belum merespons</b> (<code>${escapeHtml(quickPing.message.slice(0, 120))}</code>).`;
    }
  }

  const markup: InlineKeyboardMarkup = { inline_keyboard: rows };
  const connectMsgId = await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    formatConnectMessageHtml(proxyStatusLine, notes),
    "HTML",
    markup,
  );

  if (shouldWaitForWarmup && connectMsgId) {
    const followUpPing = await pingRenderHealth(env, 24_000);
    if (followUpPing.status === "ready") {
      await safeEditTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        connectMsgId,
        formatConnectMessageHtml(
          "🟢 <b>Proxy callback Render: Sudah siap!</b> Klik tombol di bawah untuk login otomatis 1 klik.",
          notes,
        ),
        "HTML",
        markup,
      );
    }
  }
}

async function handlePastedOAuthCallbackUrl(
  env: WorkerEnv,
  userId: string,
  chatId: string,
  rawText: string,
  workerOrigin: string,
): Promise<boolean> {
  const allowedOrigins = resolveAllowedOAuthOrigins(env, workerOrigin);
  const parsed = parseOAuthCallbackUrl(rawText, allowedOrigins);
  if (!parsed) {
    return false;
  }

  const result =
    parsed.provider === "meta"
      ? await completeMetaOAuthFromParams(env, {
          code: parsed.code,
          state: parsed.state,
          oauthError: parsed.oauthError,
          redirectUri: parsed.redirectUri,
          expectedUserId: userId,
          notifyTelegram: false,
        })
      : parsed.provider === "threads"
        ? await completeThreadsOAuthFromParams(env, {
            code: parsed.code,
            state: parsed.state,
            oauthError: parsed.oauthError,
            redirectUri: parsed.redirectUri,
            expectedUserId: userId,
            notifyTelegram: false,
          })
        : await completeTikTokOAuthFromParams(env, {
            code: parsed.code,
            state: parsed.state,
            oauthError: parsed.oauthError,
            redirectUri: parsed.redirectUri,
            expectedUserId: userId,
            notifyTelegram: false,
          });

  if (result.ok) {
    const label =
      parsed.provider === "meta" ? "Meta" : parsed.provider === "threads" ? "Threads" : "TikTok";
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `✅ <b>Akun ${label} berhasil dihubungkan!</b>\n\n${(result.summaryLines ?? []).join("\n")}\n\nCek status lengkap kapan saja lewat /accounts.`,
      "HTML",
    );
  } else {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `❌ <b>${escapeHtml(result.title)}:</b>\n<code>${escapeHtml((result.error ?? "Gagal memproses OAuth.").slice(0, 600))}</code>`,
      "HTML",
    );
  }
  return true;
}

async function buildAccountsStatusView(
  env: WorkerEnv,
): Promise<{ text: string; markup?: InlineKeyboardMarkup }> {
  const accounts = await listSocialAccounts(env.DB);
  const byProvider = new Map(accounts.map((acc) => [acc.provider, acc]));

  const lines: string[] = [];
  const disconnectButtons: InlineKeyboardButton[] = [];
  let hasThreads = false;
  let hasTikTok = false;

  for (const provider of ALL_SOCIAL_PROVIDERS) {
    const acc = byProvider.get(provider);
    if (!acc) {
      lines.push(`${PROVIDER_LABELS[provider]}: ⚪ Belum terhubung`);
      continue;
    }

    let expiryInfo = "Permanen";
    if (provider === "tiktok") {
      const modeTag = getTikTokPostMode(env) === "direct" ? "Direct Post" : "Inbox/Draft";
      if (acc.refresh_expires_at) {
        const refMs = Date.parse(acc.refresh_expires_at);
        if (Number.isFinite(refMs)) {
          const daysLeft = Math.floor((refMs - Date.now()) / (24 * 60 * 60 * 1000));
          expiryInfo =
            daysLeft < 0
              ? `🔴 Refresh token kedaluwarsa — jalankan /connect ulang (${modeTag})`
              : `auto-refresh aktif (~${daysLeft} hari lagi, mode ${modeTag})`;
        } else {
          expiryInfo = `auto-refresh aktif (mode ${modeTag})`;
        }
      } else {
        expiryInfo = `aktif (mode ${modeTag})`;
      }
    } else if (acc.expires_at) {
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
      provider === "facebook_page"
        ? "Putus FB"
        : provider === "instagram"
          ? "Putus IG"
          : provider === "threads"
            ? "Putus Threads"
            : "Putus TikTok";
    disconnectButtons.push({
      text: `🔌 ${shortLabel}`,
      callback_data: `${CALLBACK_DISCONNECT_PREFIX}${provider}`,
      style: "danger",
    });
    if (provider === "threads") {
      hasThreads = true;
    }
    if (provider === "tiktok") {
      hasTikTok = true;
    }
  }

  const keyboard: InlineKeyboardButton[][] = [];
  const refreshRow: InlineKeyboardButton[] = [];
  if (hasThreads) {
    refreshRow.push({
      text: "🔄 Refresh Threads",
      callback_data: CALLBACK_REFRESH_THREADS,
      style: "primary",
    });
  }
  if (hasTikTok) {
    refreshRow.push({
      text: "🔄 Refresh TikTok",
      callback_data: CALLBACK_REFRESH_TIKTOK,
      style: "primary",
    });
  }
  if (refreshRow.length > 0) {
    keyboard.push(refreshRow);
  }
  for (let i = 0; i < disconnectButtons.length; i += 2) {
    keyboard.push(disconnectButtons.slice(i, i + 2));
  }

  const text =
    "🔐 <b>Status Koneksi Akun Medsos</b>\n\n" +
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

async function handleRefreshTikTokCallback(
  env: WorkerEnv,
  callbackQuery: TelegramCallbackQuery,
): Promise<void> {
  const chatId = String(callbackQuery.message?.chat.id ?? callbackQuery.from.id);
  const tiktokAcc = await getSocialAccount(env.DB, "tiktok");
  if (!tiktokAcc) {
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "Akun TikTok belum terhubung.");
    return;
  }

  try {
    await ensureFreshTikTokToken(env, tiktokAcc, true);
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "✅ Token TikTok diperbarui!");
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
    await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, "❌ Gagal refresh token TikTok.");
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `❌ <b>Gagal refresh token TikTok:</b>\n<code>${escapeHtml(errMsg.slice(0, 400))}</code>\n\nSilakan jalankan /connect untuk login ulang.`,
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
  if (targetRaw !== "all" && !isSocialProvider(targetRaw)) {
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
      "⚠️ Media R2 tidak tersedia atau sudah kedaluwarsa (24 jam).",
      true,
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
  const requestedProviders: SocialProvider[] =
    targetRaw === "all"
      ? connectedAccounts.length > 0
        ? ALL_SOCIAL_PROVIDERS.filter((p) => accountByProvider.has(p))
        : [...ALL_SOCIAL_PROVIDERS]
      : [targetRaw];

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
    await answerCallbackQuery(
      env.TELEGRAM_BOT_TOKEN,
      callbackQuery.id,
      "Tidak ada target baru untuk dipublish.",
      true,
    );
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
  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");

  for (const provider of toDispatch) {
    const publishJobId = crypto.randomUUID();
    await createPublishJob(env.DB, {
      id: publishJobId,
      renderJobId,
      provider,
    });

    const dispatchRes = await triggerPublishJob(env, publishJobId);
    if (dispatchRes.status === "error") {
      await updatePublishJobResult(env.DB, {
        publishJobId,
        status: "failed",
        errorMessage: dispatchRes.message.slice(0, 500),
      });
    }
  }

  await syncPublishStatusCard(env, renderJob, skippedNotes);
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
      true,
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
  if (data === CALLBACK_REFRESH_TIKTOK) {
    await handleRefreshTikTokCallback(env, callbackQuery);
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

  // Izinkan paste URL callback OAuth langsung di chat Telegram (bypass blokir ISP *.workers.dev)
  if (await handlePastedOAuthCallbackUrl(env, userId, chatId, text, workerOrigin)) {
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
        await enqueueRenderJob(env, userId, chatId, driveUrl, hashtag, message.message_id);
      } else {
        await promptForHashtag(env, userId, chatId, driveUrl, false, message.message_id);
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
          await enqueueRenderJob(env, userId, chatId, driveUrl, hashtag, message.message_id);
        } else {
          await promptForHashtag(env, userId, chatId, driveUrl, true, message.message_id);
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

    await enqueueRenderJob(
      env,
      userId,
      chatId,
      session.pending_drive_url,
      cleanHashtag,
      message.message_id,
    );
  }
}
