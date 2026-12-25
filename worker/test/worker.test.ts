import { afterEach, describe, expect, it, vi } from "vitest";
import { isUserAuthorized, timingSafeSecretEqual } from "../src/auth.ts";
import { formatWitaTimestamp } from "../src/handler.ts";
import worker from "../src/index.ts";
import { extractDriveUrlAndOptionalHashtag, validateDriveUrl } from "../src/parser.ts";
import {
  CALLBACK_CANCEL_FLOW,
  CALLBACK_CHECK_WAKE,
  CALLBACK_RESET_ACTIVE_JOBS,
  CALLBACK_START_FLOW,
} from "../src/telegram.ts";
import type { JobRow, UserSessionRow, WorkerEnv } from "../src/types.ts";

class InMemoryD1Mock {
  sessions = new Map<string, UserSessionRow>();
  jobs = new Map<string, JobRow>();

  prepare(sql: string) {
    const self = this;
    const makeExecutor = (args: unknown[]) => ({
      async first<T>(): Promise<T | null> {
        if (sql.includes("FROM user_sessions WHERE user_id = ?")) {
          return (self.sessions.get(String(args[0])) ?? null) as T | null;
        }
        if (sql.includes("FROM jobs WHERE id = ?")) {
          return (self.jobs.get(String(args[0])) ?? null) as T | null;
        }
        if (sql.includes("COUNT(*) AS cnt FROM jobs")) {
          let cnt = 0;
          for (const j of self.jobs.values()) {
            if (j.status === "queued" || j.status === "running") cnt += 1;
          }
          return { cnt } as T;
        }
        if (sql.includes("FROM jobs ORDER BY created_at DESC LIMIT 1")) {
          const all = [...self.jobs.values()].sort((a, b) =>
            b.created_at.localeCompare(a.created_at),
          );
          return (all[0] ?? null) as T | null;
        }
        return null;
      },
      async all<T>(): Promise<{ results: T[] }> {
        if (sql.includes("FROM user_sessions") && sql.includes("state = 'WAKING_RENDER'")) {
          const cutoff = String(args[0]);
          const rows = [...self.sessions.values()]
            .filter((s) => s.state === "WAKING_RENDER" && s.updated_at >= cutoff)
            .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
          return { results: rows as unknown as T[] };
        }
        if (sql.includes("FROM jobs") && sql.includes("status = 'queued'")) {
          const limit = Number(args[0] ?? 5);
          const rows = [...self.jobs.values()]
            .filter((j) => j.status === "queued")
            .sort((a, b) => a.created_at.localeCompare(b.created_at))
            .slice(0, limit)
            .map((j) => ({ id: j.id }));
          return { results: rows as unknown as T[] };
        }
        return { results: [] };
      },
      async run() {
        if (sql.includes("INSERT INTO user_sessions")) {
          const [user_id, chat_id, state, pending_drive_url, wake_message_id, updated_at] =
            args as [
              string,
              string,
              UserSessionRow["state"],
              string | null,
              number | null,
              string,
            ];
          self.sessions.set(user_id, {
            user_id,
            chat_id,
            state,
            pending_drive_url,
            wake_message_id,
            updated_at,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("UPDATE user_sessions") && sql.includes("SET state = 'ASK_DRIVE_URL'")) {
          const [updated_at, user_id] = args as [string, string];
          const existing = self.sessions.get(user_id);
          if (existing && existing.state === "WAKING_RENDER") {
            existing.state = "ASK_DRIVE_URL";
            existing.pending_drive_url = null;
            existing.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("DELETE FROM user_sessions")) {
          const deleted = self.sessions.delete(String(args[0]));
          return { meta: { changes: deleted ? 1 : 0 } };
        }
        if (sql.includes("INSERT INTO jobs")) {
          const [
            id,
            user_id,
            chat_id,
            status_message_id,
            drive_url,
            hashtag,
            created_at,
            updated_at,
          ] = args as [string, string, string, number | null, string, string, string, string];
          self.jobs.set(id, {
            id,
            user_id,
            chat_id,
            status_message_id,
            drive_url,
            hashtag,
            status: "queued",
            files_json: null,
            elapsed_seconds: null,
            error_message: null,
            created_at,
            updated_at,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("SET status = 'running'")) {
          const [updated_at, id] = args as [string, string];
          const job = self.jobs.get(id);
          if (job && job.status === "queued") {
            job.status = "running";
            job.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("WHERE status IN ('queued', 'running') AND updated_at < ?")) {
          const [now, cutoff] = args as [string, string];
          let changes = 0;
          for (const job of self.jobs.values()) {
            if ((job.status === "queued" || job.status === "running") && job.updated_at < cutoff) {
              job.status = "failed";
              job.error_message =
                "Timeout: job melewati batas 15 menit (mesin render idle/restart)";
              job.updated_at = now;
              changes += 1;
            }
          }
          return { meta: { changes } };
        }
        if (sql.includes("WHERE status IN ('queued', 'running')")) {
          const [now] = args as [string];
          let changes = 0;
          for (const job of self.jobs.values()) {
            if (job.status === "queued" || job.status === "running") {
              job.status = "failed";
              job.error_message = "Direset manual melalui tombol /status Telegram";
              job.updated_at = now;
              changes += 1;
            }
          }
          return { meta: { changes } };
        }
        if (sql.includes("UPDATE jobs") && sql.includes("files_json")) {
          const [status, filesJson, elapsedSeconds, errorMessage, updated_at, id] = args as [
            JobRow["status"],
            string | null,
            number | null,
            string | null,
            string,
            string,
          ];
          const job = self.jobs.get(id);
          if (!job) return { meta: { changes: 0 } };
          job.status = status;
          if (filesJson !== null) job.files_json = filesJson;
          if (elapsedSeconds !== null) job.elapsed_seconds = elapsedSeconds;
          job.error_message = errorMessage;
          job.updated_at = updated_at;
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      },
    });
    return {
      ...makeExecutor([]),
      bind(...args: unknown[]) {
        return makeExecutor(args);
      },
    };
  }
}

function createTestEnv(dbMock: InMemoryD1Mock, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: dbMock as unknown as D1Database,
    RENDER_SERVICE_URL: "https://posting-misi-renderer.onrender.com",
    TELEGRAM_BOT_TOKEN: "test-bot-token",
    TELEGRAM_WEBHOOK_SECRET: "tg-webhook-secret-123",
    ALLOWED_USER_IDS: "1257385840",
    WORKER_CALLBACK_SECRET: "cb-secret-456",
    ...overrides,
  };
}

function createMockCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    async flush() {
      await Promise.all(pending);
    },
  };
}

async function sendWebhook(env: WorkerEnv, body: Record<string, unknown>) {
  const { ctx, flush } = createMockCtx();
  const res = await worker.fetch(
    new Request("https://example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET,
      },
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
  expect(res.status).toBe(200);
  await flush();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parser", () => {
  it("extracts folder URL without hashtag", () => {
    const res = extractDriveUrlAndOptionalHashtag(
      "https://drive.google.com/drive/folders/abc123?usp=sharing",
    );
    expect(res.driveUrl).toBe("https://drive.google.com/drive/folders/abc123?usp=sharing");
    expect(res.hashtag).toBeNull();
  });

  it("extracts folder URL with hashtag in one message", () => {
    const res = extractDriveUrlAndOptionalHashtag(
      "https://drive.google.com/drive/folders/abc123 #MisiHarian #Kopdes",
    );
    expect(res.driveUrl).toBe("https://drive.google.com/drive/folders/abc123");
    expect(res.hashtag).toBe("#MisiHarian #Kopdes");
  });

  it("rejects single file Google Drive URL", () => {
    expect(() => validateDriveUrl("https://drive.google.com/file/d/xyz/view")).toThrow(
      /link file tunggal/i,
    );
  });
});

describe("auth", () => {
  it("verifies secrets in constant time", async () => {
    expect(await timingSafeSecretEqual("secret-abc", "secret-abc")).toBe(true);
    expect(await timingSafeSecretEqual("secret-abc", "secret-xyz")).toBe(false);
    expect(await timingSafeSecretEqual(null, "secret-abc")).toBe(false);
  });

  it("enforces ALLOWED_USER_IDS whitelist", () => {
    expect(isUserAuthorized(1257385840, "1257385840,999")).toBe(true);
    expect(isUserAuthorized(11111, "1257385840")).toBe(false);
    expect(isUserAuthorized(11111, "")).toBe(true);
  });
});

describe("worker HTTP routes & wake-first Render flow", () => {
  it("returns 200 on GET /health and rejects unauthorized webhook/internal routes with 401", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const { ctx } = createMockCtx();

    const healthRes = await worker.fetch(new Request("https://example.workers.dev/health"), env, ctx);
    expect(healthRes.status).toBe(200);

    const whRes = await worker.fetch(
      new Request("https://example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
        body: JSON.stringify({ update_id: 1 }),
      }),
      env,
      ctx,
    );
    expect(whRes.status).toBe(401);

    const readyRes = await worker.fetch(
      new Request("https://example.workers.dev/internal/renderer-ready", {
        method: "POST",
        headers: { "X-Callback-Secret": "wrong" },
      }),
      env,
      ctx,
    );
    expect(readyRes.status).toBe(401);

    const pendingRes = await worker.fetch(
      new Request("https://example.workers.dev/internal/jobs/pending", {
        method: "GET",
        headers: { "X-Callback-Secret": "wrong" },
      }),
      env,
      ctx,
    );
    expect(pendingRes.status).toBe(401);
  });

  it("blocks free-text Drive URL while idle and prompts user to press Start button", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        if (url.includes("api.telegram.org")) {
          tgCalls.push({ method: url.split("/").pop() ?? "", body });
          return Response.json({ ok: true, result: { message_id: 101 } });
        }
        return new Response("unexpected", { status: 500 });
      }),
    );

    await sendWebhook(env, {
      update_id: 10,
      message: {
        message_id: 1,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "https://drive.google.com/drive/folders/folder123",
      },
    });

    expect(db.sessions.size).toBe(0);
    expect(db.jobs.size).toBe(0);
    expect(tgCalls).toHaveLength(1);
    expect(tgCalls[0].method).toBe("sendMessage");
    expect(String(tgCalls[0].body.text)).toContain("Start");
    expect(tgCalls[0].body.reply_markup).toEqual({
      inline_keyboard: [[{ text: "🚀 Start", callback_data: CALLBACK_START_FLOW }]],
    });
  });

  it("runs full flow: Start button -> Render awake -> Drive link -> Hashtag -> POST /render -> atomic claim (409 on 2nd) -> completed callback", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const fetchCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        fetchCalls.push({ url, body });

        if (url.includes("api.telegram.org")) {
          return Response.json({ ok: true, result: { message_id: 777 } });
        }
        if (url === "https://posting-misi-renderer.onrender.com/health") {
          return Response.json({ ok: true, service: "posting-misi-renderer" });
        }
        if (url === "https://posting-misi-renderer.onrender.com/render") {
          return Response.json(
            { ok: true, job_id: body?.job_id, queued: true, queue_position: 0 },
            { status: 202 },
          );
        }
        return new Response("not found", { status: 404 });
      }),
    );

    // 1. Klik tombol Start
    await sendWebhook(env, {
      update_id: 100,
      callback_query: {
        id: "cb-1",
        from: { id: 1257385840 },
        message: { message_id: 50, chat: { id: 1257385840 } },
        data: CALLBACK_START_FLOW,
      },
    });
    expect(db.sessions.get("1257385840")?.state).toBe("ASK_DRIVE_URL");

    // 2. Kirim link folder Google Drive
    await sendWebhook(env, {
      update_id: 101,
      message: {
        message_id: 51,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "https://drive.google.com/drive/folders/folder123",
      },
    });
    expect(db.sessions.get("1257385840")?.state).toBe("ASK_HASHTAG");

    // 3. Kirim hashtag -> POST /render
    await sendWebhook(env, {
      update_id: 102,
      message: {
        message_id: 52,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "#PostingMisi #Render",
      },
    });
    expect(db.sessions.has("1257385840")).toBe(false);
    expect(db.jobs.size).toBe(1);

    const [job] = [...db.jobs.values()];
    const renderCall = fetchCalls.find((c) => c.url.endsWith("/render"));
    expect(renderCall?.body).toEqual({ job_id: job.id });

    // 4. GET /internal/jobs/pending menemukan job queued
    const { ctx: ctxPending } = createMockCtx();
    const pendingRes = await worker.fetch(
      new Request("https://example.workers.dev/internal/jobs/pending", {
        method: "GET",
        headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
      }),
      env,
      ctxPending,
    );
    expect(pendingRes.status).toBe(200);
    expect(await pendingRes.json()).toEqual({ ok: true, job_ids: [job.id] });

    // 5. Klaim pertama berhasil (200), klaim kedua ditolak (409)
    const { ctx: ctxClaim } = createMockCtx();
    const claim1 = await worker.fetch(
      new Request(`https://example.workers.dev/internal/jobs/${job.id}`, {
        method: "GET",
        headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
      }),
      env,
      ctxClaim,
    );
    expect(claim1.status).toBe(200);
    expect(db.jobs.get(job.id)?.status).toBe("running");

    const claim2 = await worker.fetch(
      new Request(`https://example.workers.dev/internal/jobs/${job.id}`, {
        method: "GET",
        headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
      }),
      env,
      ctxClaim,
    );
    expect(claim2.status).toBe(409);

    // 6. Callback selesai
    const cbRes = await worker.fetch(
      new Request("https://example.workers.dev/internal/job-callback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
        },
        body: JSON.stringify({
          job_id: job.id,
          status: "completed",
          elapsed_seconds: 38.4,
          files: [{ name: "video_1.mp4", size: "5.20 MB" }],
          telegram_notified: true,
        }),
      }),
      env,
      ctxClaim,
    );
    expect(cbRes.status).toBe(200);
    expect(db.jobs.get(job.id)?.status).toBe("completed");
  });

  it("handles Render cold-start timeout during Start, promotes atomically on POST /internal/renderer-ready without duplicate prompt", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const editTexts: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        if (url.includes("api.telegram.org")) {
          if (url.endsWith("/editMessageText") && typeof body?.text === "string") {
            editTexts.push(body.text);
          }
          return Response.json({ ok: true, result: { message_id: 888 } });
        }
        if (url.endsWith("/health")) {
          const timeoutErr = new Error("Request timed out");
          timeoutErr.name = "TimeoutError";
          throw timeoutErr;
        }
        return new Response("not found", { status: 404 });
      }),
    );

    // Klik Start -> Render timeout (sedang booting)
    await sendWebhook(env, {
      update_id: 200,
      callback_query: {
        id: "cb-wake",
        from: { id: 1257385840 },
        message: { message_id: 60, chat: { id: 1257385840 } },
        data: CALLBACK_START_FLOW,
      },
    });
    expect(db.sessions.get("1257385840")?.state).toBe("WAKING_RENDER");
    expect(editTexts.some((t) => t.includes("booting"))).toBe(true);

    // User klik Cek Status Bangun saat masih timeout -> tetap WAKING_RENDER
    await sendWebhook(env, {
      update_id: 201,
      callback_query: {
        id: "cb-check",
        from: { id: 1257385840 },
        message: { message_id: 888, chat: { id: 1257385840 } },
        data: CALLBACK_CHECK_WAKE,
      },
    });
    expect(db.sessions.get("1257385840")?.state).toBe("WAKING_RENDER");

    // Render selesai boot -> kirim POST /internal/renderer-ready
    const { ctx } = createMockCtx();
    const readyRes1 = await worker.fetch(
      new Request("https://example.workers.dev/internal/renderer-ready", {
        method: "POST",
        headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
      }),
      env,
      ctx,
    );
    expect(readyRes1.status).toBe(200);
    expect(await readyRes1.json()).toEqual({ ok: true, promoted: 1 });
    expect(db.sessions.get("1257385840")?.state).toBe("ASK_DRIVE_URL");

    // Panggilan kedua /internal/renderer-ready tidak mempromosikan ulang (0 duplikat)
    const readyRes2 = await worker.fetch(
      new Request("https://example.workers.dev/internal/renderer-ready", {
        method: "POST",
        headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
      }),
      env,
      ctx,
    );
    expect(await readyRes2.json()).toEqual({ ok: true, promoted: 0 });

    // Klik Batal -> bersihkan sesi
    await sendWebhook(env, {
      update_id: 202,
      callback_query: {
        id: "cb-cancel",
        from: { id: 1257385840 },
        message: { message_id: 888, chat: { id: 1257385840 } },
        data: CALLBACK_CANCEL_FLOW,
      },
    });
    expect(db.sessions.has("1257385840")).toBe(false);
  });

  it("reports Render wake error and fallback job failure error directly to Telegram", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const tgEdits: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        if (url.includes("api.telegram.org")) {
          if (url.endsWith("/editMessageText") && typeof body?.text === "string") {
            tgEdits.push(body.text);
          }
          return Response.json({ ok: true, result: { message_id: 901 } });
        }
        if (url.endsWith("/health")) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    // Wake error 502 -> hapus sesi & update Telegram langsung
    await sendWebhook(env, {
      update_id: 300,
      callback_query: {
        id: "cb-err",
        from: { id: 1257385840 },
        message: { message_id: 70, chat: { id: 1257385840 } },
        data: CALLBACK_START_FLOW,
      },
    });
    expect(db.sessions.has("1257385840")).toBe(false);
    expect(tgEdits.some((t) => t.includes("Gagal membangunkan mesin render") && t.includes("502"))).toBe(
      true,
    );

    // Fallback error callback: telegram_notified = false -> Worker kirim error ke Telegram
    db.jobs.set("job-fallback-123456", {
      id: "job-fallback-123456",
      user_id: "1257385840",
      chat_id: "1257385840",
      status_message_id: 902,
      drive_url: "https://drive.google.com/drive/folders/x",
      hashtag: "#Test",
      status: "running",
      files_json: null,
      elapsed_seconds: null,
      error_message: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const { ctx } = createMockCtx();
    const cbRes = await worker.fetch(
      new Request("https://example.workers.dev/internal/job-callback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
        },
        body: JSON.stringify({
          job_id: "job-fallback-123456",
          status: "failed",
          error_message: "Folder Google Drive tidak dapat diakses publik",
          telegram_notified: false,
        }),
      }),
      env,
      ctx,
    );
    expect(cbRes.status).toBe(200);
    expect(db.jobs.get("job-fallback-123456")?.status).toBe("failed");
    expect(
      tgEdits.some((t) => t.includes("Folder Google Drive tidak dapat diakses publik")),
    ).toBe(true);
  });

  it("blocks new jobs while an active job is running, expires stale jobs > 15m, and resets via Reset Job Macet button", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const tgMessages: Array<{ method: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        if (url.includes("api.telegram.org")) {
          tgMessages.push({ method: url.split("/").pop() ?? "", body });
          return Response.json({ ok: true, result: { message_id: 950 } });
        }
        if (url.endsWith("/health")) {
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const nowIso = new Date().toISOString();
    db.jobs.set("active-job-12345678", {
      id: "active-job-12345678",
      user_id: "1257385840",
      chat_id: "1257385840",
      status_message_id: 100,
      drive_url: "https://drive.google.com/drive/folders/a",
      hashtag: "#Active",
      status: "running",
      files_json: null,
      elapsed_seconds: null,
      error_message: null,
      created_at: nowIso,
      updated_at: nowIso,
    });

    // 1. Klik Start saat ada job aktif -> ditolak, sesi tidak dibuat, tombol Reset muncul
    await sendWebhook(env, {
      update_id: 400,
      callback_query: {
        id: "cb-locked",
        from: { id: 1257385840 },
        message: { message_id: 80, chat: { id: 1257385840 } },
        data: CALLBACK_START_FLOW,
      },
    });
    expect(db.sessions.size).toBe(0);
    const lockMsg = tgMessages.find(
      (m) => m.method === "sendMessage" && String(m.body.text).includes("sedang diproses"),
    );
    expect(lockMsg).toBeDefined();
    expect(JSON.stringify(lockMsg?.body.reply_markup)).toContain(CALLBACK_RESET_ACTIVE_JOBS);

    // 2. Submit hashtag (double guard) juga ditolak saat ada job aktif
    db.sessions.set("1257385840", {
      user_id: "1257385840",
      chat_id: "1257385840",
      state: "ASK_HASHTAG",
      pending_drive_url: "https://drive.google.com/drive/folders/b",
      wake_message_id: null,
      updated_at: nowIso,
    });
    await sendWebhook(env, {
      update_id: 401,
      message: {
        message_id: 81,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "#SecondJob",
      },
    });
    expect(db.jobs.size).toBe(1);
    expect(db.sessions.size).toBe(0);

    // 3. Klik tombol Reset Job Macet -> job aktif jadi failed & bot kembali Idle
    await sendWebhook(env, {
      update_id: 402,
      callback_query: {
        id: "cb-reset",
        from: { id: 1257385840 },
        message: { message_id: 950, chat: { id: 1257385840 } },
        data: CALLBACK_RESET_ACTIVE_JOBS,
      },
    });
    expect(db.jobs.get("active-job-12345678")?.status).toBe("failed");

    // 4. Stale job (> 15 menit) otomatis expire saat GET /internal/jobs/pending
    const oldIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    db.jobs.set("stale-job-12345678", {
      id: "stale-job-12345678",
      user_id: "1257385840",
      chat_id: "1257385840",
      status_message_id: 101,
      drive_url: "https://drive.google.com/drive/folders/stale",
      hashtag: "#Stale",
      status: "queued",
      files_json: null,
      elapsed_seconds: null,
      error_message: null,
      created_at: oldIso,
      updated_at: oldIso,
    });

    const { ctx } = createMockCtx();
    const pendingRes = await worker.fetch(
      new Request("https://example.workers.dev/internal/jobs/pending", {
        method: "GET",
        headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
      }),
      env,
      ctx,
    );
    expect(pendingRes.status).toBe(200);
    expect(await pendingRes.json()).toEqual({ ok: true, job_ids: [] });
    expect(db.jobs.get("stale-job-12345678")?.status).toBe("failed");
  });

  it("formats UTC ISO timestamps to WITA (UTC+8) and displays WITA in /status", async () => {
    expect(formatWitaTimestamp("2026-12-25T02:24:04.000Z")).toBe("25-12-2026 10:24:04 WITA");
    expect(formatWitaTimestamp("2026-12-24T17:30:05.000Z")).toBe("25-12-2026 01:30:05 WITA");
    expect(formatWitaTimestamp("not-a-date")).toBe("not-a-date");

    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const sentMessages: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/sendMessage")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
          sentMessages.push(body.text ?? "");
          return Response.json({ ok: true, result: { message_id: 700 } });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    db.jobs.set("completed-job-12345678", {
      id: "completed-job-12345678",
      user_id: "1257385840",
      chat_id: "1257385840",
      status_message_id: 200,
      drive_url: "https://drive.google.com/drive/folders/done",
      hashtag: "#WitaTest",
      status: "completed",
      files_json: JSON.stringify([{ name: "video_1.mp4", size: "9.02 MB" }]),
      elapsed_seconds: 56.2,
      error_message: null,
      created_at: "2026-12-25T02:23:08.000Z",
      updated_at: "2026-12-25T02:24:04.000Z",
    });

    await sendWebhook(env, {
      update_id: 500,
      message: {
        message_id: 201,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "/status",
      },
    });

    expect(sentMessages.some((m) => m.includes("25-12-2026 10:24:04 WITA"))).toBe(true);
    expect(sentMessages.some((m) => m.includes("2026-12-25T02:24:04.000Z"))).toBe(false);
  });
});
