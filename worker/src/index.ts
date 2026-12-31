import { timingSafeSecretEqual } from "./auth.ts";
import { decryptSecret } from "./crypto.ts";
import {
  expireStaleJobs,
  expireStalePublishJobs,
  getJobById,
  getPublishJobById,
  getSocialAccount,
  listPublishJobsForRenderJob,
  listQueuedJobs,
  listQueuedPublishJobs,
  listSocialAccounts,
  listWakingSessions,
  markJobRunning,
  markPublishJobPublishing,
  updateJobResult,
  updatePublishJobResult,
} from "./db.ts";
import {
  handleTelegramUpdate,
  notifySessionRenderReady,
  sendOrUpdatePublishLinksReport,
  syncPublishStatusCard,
} from "./handler.ts";
import {
  renderDataDeletionPage,
  renderLandingPage,
  renderPrivacyPolicyPage,
  renderTermsOfServicePage,
} from "./legal.ts";
import {
  deleteJobMedia,
  handleInternalMediaPut,
  handleSignedMediaRequest,
  signManifestMediaUrls,
} from "./media.ts";
import {
  ensureFreshThreadsToken,
  ensureFreshTikTokToken,
  getMetaGraphVersion,
  getTikTokPostMode,
  getTikTokPrivacyLevel,
  handleMetaComplianceCallback,
  handleMetaOAuthCallback,
  handleThreadsOAuthCallback,
  handleTikTokOAuthCallback,
} from "./oauth.ts";
import { escapeHtml } from "./parser.ts";
import {
  START_AGAIN_BUTTON_MARKUP,
  safeEditTelegramMessage,
  sendTelegramMessage,
} from "./telegram.ts";
import type {
  JobCallbackPayload,
  MediaManifest,
  PublishJobCallbackPayload,
  TelegramUpdate,
  WorkerEnv,
} from "./types.ts";

const JOB_ID_PATH_PATTERN = /^\/internal\/jobs\/([0-9a-fA-F-]{16,64})$/;
const PUBLISH_JOB_ID_PATH_PATTERN = /^\/internal\/publish-jobs\/([0-9a-fA-F-]{16,64})$/;
const INTERNAL_MEDIA_PATH_PATTERN = /^\/internal\/media\/([0-9a-fA-F-]{16,64})\/([^/]+)$/;
const PUBLIC_MEDIA_PATH_PATTERN = /^\/media\/([0-9a-fA-F-]{16,64})\/([^/]+)$/;

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      if (request.method === "GET" && pathname === "/health") {
        return Response.json({
          ok: true,
          service: "posting-misi-bot",
          timestamp: new Date().toISOString(),
        });
      }

      // Halaman publik & dokumen legal (Meta + TikTok Developer compliance)
      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/") {
        return renderLandingPage(url.origin, request.method);
      }

      if (
        (request.method === "GET" || request.method === "HEAD") &&
        (pathname === "/privacy" || pathname === "/privacy-policy")
      ) {
        return renderPrivacyPolicyPage(url.origin, request.method);
      }

      if (
        (request.method === "GET" || request.method === "HEAD") &&
        (pathname === "/terms" || pathname === "/terms-of-service")
      ) {
        return renderTermsOfServicePage(url.origin, request.method);
      }

      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/data-deletion") {
        return renderDataDeletionPage(
          url.origin,
          url.searchParams.get("code"),
          request.method,
        );
      }

      // OAuth callbacks Meta (FB Page + IG) & Threads + Compliance endpoints
      if (request.method === "GET" && pathname === "/oauth/meta/callback") {
        return handleMetaOAuthCallback(request, env);
      }

      if (request.method === "GET" && pathname === "/oauth/threads/callback") {
        return handleThreadsOAuthCallback(request, env);
      }

      if (request.method === "GET" && pathname === "/oauth/tiktok/callback") {
        return handleTikTokOAuthCallback(request, env);
      }

      if (
        (request.method === "GET" || request.method === "POST") &&
        pathname === "/oauth/meta/deauthorize"
      ) {
        return handleMetaComplianceCallback("deauthorize", url.origin);
      }

      if (
        (request.method === "GET" || request.method === "POST") &&
        pathname === "/oauth/meta/data-deletion"
      ) {
        return handleMetaComplianceCallback("data-deletion", url.origin);
      }

      // Public signed media URLs (untuk diunduh server Meta & Threads dari R2)
      const publicMediaMatch = PUBLIC_MEDIA_PATH_PATTERN.exec(pathname);
      if ((request.method === "GET" || request.method === "HEAD") && publicMediaMatch) {
        return handleSignedMediaRequest(
          request,
          env,
          publicMediaMatch[1],
          decodeURIComponent(publicMediaMatch[2]),
        );
      }

      // Internal media upload dari Render ke R2
      const internalMediaMatch = INTERNAL_MEDIA_PATH_PATTERN.exec(pathname);
      if (request.method === "PUT" && internalMediaMatch) {
        const providedSecret = request.headers.get("X-Callback-Secret");
        const valid = await timingSafeSecretEqual(providedSecret, env.WORKER_CALLBACK_SECRET);
        if (!valid) {
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }
        return handleInternalMediaPut(
          request,
          env,
          internalMediaMatch[1],
          decodeURIComponent(internalMediaMatch[2]),
        );
      }

      if (request.method === "POST" && pathname === "/telegram/webhook") {
        const providedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        const valid = await timingSafeSecretEqual(providedSecret, env.TELEGRAM_WEBHOOK_SECRET);
        if (!valid) {
          console.error(JSON.stringify({ message: "unauthorized telegram webhook request" }));
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }

        let update: TelegramUpdate;
        try {
          update = (await request.json()) as TelegramUpdate;
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON payload" }, { status: 400 });
        }

        ctx.waitUntil(
          handleTelegramUpdate(update, env, url.origin).catch((error) => {
            console.error(
              JSON.stringify({
                message: "telegram update handler error",
                update_id: update.update_id,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }),
        );

        return Response.json({ ok: true });
      }

      if (request.method === "POST" && pathname === "/internal/renderer-ready") {
        const providedSecret = request.headers.get("X-Callback-Secret");
        const valid = await timingSafeSecretEqual(providedSecret, env.WORKER_CALLBACK_SECRET);
        if (!valid) {
          console.error(JSON.stringify({ message: "unauthorized renderer-ready callback" }));
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }

        const wakingSessions = await listWakingSessions(env.DB, 600);
        let promotedCount = 0;
        for (const session of wakingSessions) {
          const promoted = await notifySessionRenderReady(env, session);
          if (promoted) {
            promotedCount += 1;
          }
        }

        console.log(
          JSON.stringify({
            message: "renderer ready callback processed",
            waking_found: wakingSessions.length,
            promoted: promotedCount,
          }),
        );
        return Response.json({ ok: true, promoted: promotedCount });
      }

      if (request.method === "GET" && pathname === "/internal/jobs/pending") {
        const providedSecret = request.headers.get("X-Callback-Secret");
        const valid = await timingSafeSecretEqual(providedSecret, env.WORKER_CALLBACK_SECRET);
        if (!valid) {
          console.error(JSON.stringify({ message: "unauthorized pending jobs fetch" }));
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }

        await expireStaleJobs(env.DB, 15);
        const jobIds = await listQueuedJobs(env.DB, 5);
        return Response.json({ ok: true, job_ids: jobIds });
      }

      if (request.method === "GET" && pathname === "/internal/publish-jobs/pending") {
        const providedSecret = request.headers.get("X-Callback-Secret");
        const valid = await timingSafeSecretEqual(providedSecret, env.WORKER_CALLBACK_SECRET);
        if (!valid) {
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }
        await expireStalePublishJobs(env.DB, 15);
        const publishJobIds = await listQueuedPublishJobs(env.DB, 10);
        return Response.json({ ok: true, publish_job_ids: publishJobIds });
      }

      const publishMatch = PUBLISH_JOB_ID_PATH_PATTERN.exec(pathname);
      if (request.method === "GET" && publishMatch) {
        const providedSecret = request.headers.get("X-Callback-Secret");
        const valid = await timingSafeSecretEqual(providedSecret, env.WORKER_CALLBACK_SECRET);
        if (!valid) {
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }

        const publishJobId = publishMatch[1];
        const publishJob = await getPublishJobById(env.DB, publishJobId);
        if (!publishJob) {
          return Response.json({ ok: false, error: "Publish job not found" }, { status: 404 });
        }

        const claimed = await markPublishJobPublishing(env.DB, publishJobId);
        if (!claimed) {
          return Response.json({ ok: false, error: "Publish job already claimed" }, { status: 409 });
        }

        const renderJob = await getJobById(env.DB, publishJob.render_job_id);
        const account = await getSocialAccount(env.DB, publishJob.provider);
        if (!renderJob || !renderJob.media_manifest_json || !account) {
          await updatePublishJobResult(env.DB, {
            publishJobId,
            status: "failed",
            errorMessage: "Data render job, media R2, atau akun medsos tidak ditemukan.",
          });
          return Response.json(
            { ok: false, error: "Missing render job, media manifest, or social account" },
            { status: 422 },
          );
        }

        let accessToken: string;
        if (publishJob.provider === "threads") {
          const fresh = await ensureFreshThreadsToken(env, account, false);
          accessToken = fresh.accessToken;
        } else if (publishJob.provider === "tiktok") {
          const fresh = await ensureFreshTikTokToken(env, account, false);
          accessToken = fresh.accessToken;
        } else {
          const encKey = env.TOKEN_ENCRYPTION_KEY?.trim();
          if (!encKey) {
            return Response.json({ ok: false, error: "TOKEN_ENCRYPTION_KEY missing" }, { status: 500 });
          }
          accessToken = await decryptSecret(account.access_token_enc, encKey);
        }

        const manifest = JSON.parse(renderJob.media_manifest_json) as MediaManifest;
        const signedMedia = await signManifestMediaUrls(env, url.origin, renderJob.id, manifest);

        ctx.waitUntil(
          syncPublishStatusCard(env, renderJob).catch((error) => {
            console.error(
              JSON.stringify({
                message: "publish status card update on claim failed",
                publish_job_id: publishJob.id,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }),
        );

        return Response.json({
          publish_job_id: publishJob.id,
          render_job_id: renderJob.id,
          chat_id: renderJob.chat_id,
          provider: publishJob.provider,
          account_id: account.account_id,
          account_name: account.account_name,
          access_token: accessToken,
          graph_version: getMetaGraphVersion(env),
          tiktok_mode: getTikTokPostMode(env),
          tiktok_privacy_level: getTikTokPrivacyLevel(env),
          caption: renderJob.hashtag,
          media: signedMedia,
        });
      }

      if (request.method === "POST" && pathname === "/internal/publish-callback") {
        const providedSecret = request.headers.get("X-Callback-Secret");
        const valid = await timingSafeSecretEqual(providedSecret, env.WORKER_CALLBACK_SECRET);
        if (!valid) {
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }

        let payload: PublishJobCallbackPayload;
        try {
          payload = (await request.json()) as PublishJobCallbackPayload;
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON payload" }, { status: 400 });
        }

        if (
          !payload.publish_job_id ||
          (payload.status !== "published" && payload.status !== "failed")
        ) {
          return Response.json(
            { ok: false, error: "Missing or invalid publish_job_id/status" },
            { status: 400 },
          );
        }

        const publishJob = await getPublishJobById(env.DB, payload.publish_job_id);
        if (!publishJob) {
          return Response.json({ ok: false, error: "Publish job not found" }, { status: 404 });
        }

        await updatePublishJobResult(env.DB, {
          publishJobId: payload.publish_job_id,
          status: payload.status,
          remotePostIds: Array.isArray(payload.remote_post_ids) ? payload.remote_post_ids : undefined,
          remotePostUrls: Array.isArray(payload.remote_post_urls) ? payload.remote_post_urls : undefined,
          errorMessage: typeof payload.error_message === "string" ? payload.error_message : undefined,
        });

        const renderJob = await getJobById(env.DB, publishJob.render_job_id);
        if (renderJob) {
          const cardUpdated = await syncPublishStatusCard(env, renderJob);
          if (payload.status === "published") {
            await sendOrUpdatePublishLinksReport(env, renderJob);

            // Bersihkan media R2 otomatis jika semua akun terhubung sudah berstatus published
            const [allPubJobs, connectedAccounts] = await Promise.all([
              listPublishJobsForRenderJob(env.DB, renderJob.id),
              listSocialAccounts(env.DB),
            ]);
            const publishedProviders = new Set(
              allPubJobs.filter((j) => j.status === "published").map((j) => j.provider),
            );
            const targetProviders =
              connectedAccounts.length > 0
                ? connectedAccounts.map((acc) => acc.provider)
                : (["facebook_page", "instagram", "threads"] as const);
            if (targetProviders.every((p) => publishedProviders.has(p))) {
              await deleteJobMedia(env.MEDIA_BUCKET, renderJob.id);
            }
          } else if (!cardUpdated) {
            const providerTitle =
              publishJob.provider === "facebook_page"
                ? "📘 Facebook Page"
                : publishJob.provider === "instagram"
                  ? "📸 Instagram"
                  : publishJob.provider === "threads"
                    ? "🧵 Threads"
                    : "🎵 TikTok";
            await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              renderJob.chat_id,
              `❌ <b>Gagal publish ke ${providerTitle}</b>\n\n` +
                `<blockquote expandable><b>Detail Teknis:</b>\n${escapeHtml((payload.error_message ?? "Kesalahan tidak diketahui").slice(0, 800))}</blockquote>`,
              "HTML",
            );
          }
        }

        return Response.json({ ok: true });
      }

      const jobMatch = JOB_ID_PATH_PATTERN.exec(pathname);
      if (request.method === "GET" && jobMatch) {
        const providedSecret = request.headers.get("X-Callback-Secret");
        const valid = await timingSafeSecretEqual(providedSecret, env.WORKER_CALLBACK_SECRET);
        if (!valid) {
          console.error(JSON.stringify({ message: "unauthorized internal job fetch" }));
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }

        const jobId = jobMatch[1];
        const job = await getJobById(env.DB, jobId);
        if (!job) {
          return Response.json({ ok: false, error: "Job not found" }, { status: 404 });
        }

        const claimed = await markJobRunning(env.DB, jobId);
        if (!claimed) {
          return Response.json({ ok: false, error: "Job already claimed" }, { status: 409 });
        }

        console.log(JSON.stringify({ message: "job claimed by runner", job_id: jobId }));

        return Response.json({
          id: job.id,
          chat_id: job.chat_id,
          status_message_id: job.status_message_id,
          drive_url: job.drive_url,
          hashtag: job.hashtag,
        });
      }

      if (request.method === "POST" && pathname === "/internal/job-callback") {
        const providedSecret = request.headers.get("X-Callback-Secret");
        const valid = await timingSafeSecretEqual(providedSecret, env.WORKER_CALLBACK_SECRET);
        if (!valid) {
          console.error(JSON.stringify({ message: "unauthorized internal callback" }));
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }

        let payload: JobCallbackPayload;
        try {
          payload = (await request.json()) as JobCallbackPayload;
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON payload" }, { status: 400 });
        }

        if (
          !payload.job_id ||
          (payload.status !== "completed" && payload.status !== "failed")
        ) {
          return Response.json(
            { ok: false, error: "Missing or invalid job_id/status" },
            { status: 400 },
          );
        }

        const updated = await updateJobResult(env.DB, {
          jobId: payload.job_id,
          status: payload.status,
          files: Array.isArray(payload.files) ? payload.files : undefined,
          mediaManifest: payload.media_manifest,
          elapsedSeconds:
            typeof payload.elapsed_seconds === "number" ? payload.elapsed_seconds : undefined,
          errorMessage:
            typeof payload.error_message === "string" ? payload.error_message : undefined,
        });

        if (!updated) {
          return Response.json({ ok: false, error: "Job not found" }, { status: 404 });
        }

        // Pengaman terakhir: jika Render gagal mengabari Telegram saat error, Worker yang kirim
        if (payload.status === "failed" && payload.telegram_notified !== true) {
          const job = await getJobById(env.DB, payload.job_id);
          if (job) {
            const errText =
              "❌ <b>Gagal memproses konten</b>\n\n" +
              `<blockquote expandable><b>Detail Teknis:</b>\n${escapeHtml((payload.error_message ?? "Terjadi kesalahan di mesin render.").slice(0, 1000))}</blockquote>`;
            const edited = await safeEditTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              job.chat_id,
              job.status_message_id,
              errText,
              "HTML",
              START_AGAIN_BUTTON_MARKUP,
            );
            if (!edited) {
              await sendTelegramMessage(
                env.TELEGRAM_BOT_TOKEN,
                job.chat_id,
                errText,
                "HTML",
                START_AGAIN_BUTTON_MARKUP,
              );
            }
          }
        }

        console.log(
          JSON.stringify({
            message: "job callback recorded",
            job_id: payload.job_id,
            status: payload.status,
          }),
        );
        return Response.json({ ok: true });
      }

      return Response.json({ ok: false, error: "Not found" }, { status: 404 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          path: pathname,
          error: message,
        }),
      );
      return Response.json({ ok: false, error: "Internal server error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<WorkerEnv>;
