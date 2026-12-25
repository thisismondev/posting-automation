import { timingSafeSecretEqual } from "./auth.ts";
import {
  expireStaleJobs,
  getJobById,
  listQueuedJobs,
  listWakingSessions,
  markJobRunning,
  updateJobResult,
} from "./db.ts";
import { handleTelegramUpdate, notifySessionRenderReady } from "./handler.ts";
import { escapeHtml } from "./parser.ts";
import {
  START_AGAIN_BUTTON_MARKUP,
  safeEditTelegramMessage,
  sendTelegramMessage,
} from "./telegram.ts";
import type { JobCallbackPayload, TelegramUpdate, WorkerEnv } from "./types.ts";

const JOB_ID_PATH_PATTERN = /^\/internal\/jobs\/([0-9a-fA-F-]{16,64})$/;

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
          handleTelegramUpdate(update, env).catch((error) => {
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
              `❌ <b>Gagal memproses konten:</b>\n` +
              `<code>${escapeHtml((payload.error_message ?? "Terjadi kesalahan di mesin render.").slice(0, 1000))}</code>`;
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
