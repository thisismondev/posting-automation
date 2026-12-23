import { afterEach, describe, expect, it, vi } from "vitest";
import { isUserAuthorized, timingSafeSecretEqual } from "../src/auth.ts";
import worker from "../src/index.ts";
import { extractDriveUrlAndOptionalHashtag, validateDriveUrl } from "../src/parser.ts";
import type { JobRow, UserSessionRow, WorkerEnv } from "../src/types.ts";

class InMemoryD1Mock {
  sessions = new Map<string, UserSessionRow>();
  jobs = new Map<string, JobRow>();

  prepare(sql: string) {
    const self = this;
    return {
      bind(...args: unknown[]) {
        return {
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
          async run() {
            if (sql.includes("INSERT INTO user_sessions")) {
              const [user_id, chat_id, state, pending_drive_url, updated_at] = args as [
                string,
                string,
                UserSessionRow["state"],
                string | null,
                string,
              ];
              self.sessions.set(user_id, {
                user_id,
                chat_id,
                state,
                pending_drive_url,
                updated_at,
              });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("DELETE FROM user_sessions")) {
              const deleted = self.sessions.delete(String(args[0]));
              return { meta: { changes: deleted ? 1 : 0 } };
            }
            if (sql.includes("INSERT INTO jobs")) {
              const [id, user_id, chat_id, status_message_id, drive_url, hashtag, created_at, updated_at] =
                args as [string, string, string, number | null, string, string, string, string];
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
        };
      },
    };
  }
}

function createTestEnv(dbMock: InMemoryD1Mock): WorkerEnv {
  return {
    DB: dbMock as unknown as D1Database,
    GITHUB_OWNER: "thisismondev",
    GITHUB_REPO: "posting-automation",
    GITHUB_WORKFLOW_FILE: "render-konten.yml",
    GITHUB_REF: "main",
    TELEGRAM_BOT_TOKEN: "test-bot-token",
    TELEGRAM_WEBHOOK_SECRET: "tg-webhook-secret-123",
    ALLOWED_USER_IDS: "1257385840",
    GITHUB_TOKEN: "ghp_test_token",
    WORKER_CALLBACK_SECRET: "cb-secret-456",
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

describe("worker HTTP routes & wizard flow", () => {
  it("returns 200 on GET /health", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const { ctx } = createMockCtx();

    const res = await worker.fetch(new Request("https://example.workers.dev/health"), env, ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; service: string };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("posting-misi-bot");
  });

  it("rejects unauthorized Telegram webhook and internal routes with 401", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const { ctx } = createMockCtx();

    const wh = await worker.fetch(
      new Request("https://example.workers.dev/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
        body: JSON.stringify({ update_id: 1 }),
      }),
      env,
      ctx,
    );
    expect(wh.status).toBe(401);

    const cb = await worker.fetch(
      new Request("https://example.workers.dev/internal/job-callback", {
        method: "POST",
        headers: { "X-Callback-Secret": "wrong" },
        body: JSON.stringify({ job_id: "x", status: "completed" }),
      }),
      env,
      ctx,
    );
    expect(cb.status).toBe(401);
  });

  it("runs full 2-step /buat wizard, dispatches GitHub workflow with job_id only, serves internal job fetch, and records callback", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);

    const fetchCalls: Array<{ url: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const parsedBody =
          typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        fetchCalls.push({ url, body: parsedBody });

        if (url.includes("api.telegram.org")) {
          return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("api.github.com") && url.includes("/dispatches")) {
          return new Response(null, { status: 204 });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const sendUpdate = async (text: string) => {
      const { ctx, flush } = createMockCtx();
      const res = await worker.fetch(
        new Request("https://example.workers.dev/telegram/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET,
          },
          body: JSON.stringify({
            update_id: 100,
            message: {
              message_id: 10,
              from: { id: 1257385840 },
              chat: { id: 1257385840 },
              text,
            },
          }),
        }),
        env,
        ctx,
      );
      expect(res.status).toBe(200);
      await flush();
    };

    // Langkah 1: kirim link Drive langsung
    await sendUpdate("https://drive.google.com/drive/folders/folder123");
    expect(db.sessions.get("1257385840")?.state).toBe("ASK_HASHTAG");

    // Langkah 2: kirim hashtag
    await sendUpdate("#PostingMisi #Cloud");
    expect(db.sessions.has("1257385840")).toBe(false);
    expect(db.jobs.size).toBe(1);

    const [job] = [...db.jobs.values()];
    expect(job.status).toBe("queued");

    // Pastikan GitHub Actions hanya menerima job_id (tanpa drive_url/chat_id/hashtag)
    const ghCall = fetchCalls.find((c) => c.url.includes("/dispatches"));
    expect(ghCall).toBeDefined();
    expect(ghCall?.body).toEqual({
      ref: "main",
      inputs: { job_id: job.id },
    });

    // Runner mengambil detail job lewat GET /internal/jobs/:id
    const { ctx: ctx2 } = createMockCtx();
    const fetchJobRes = await worker.fetch(
      new Request(`https://example.workers.dev/internal/jobs/${job.id}`, {
        method: "GET",
        headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
      }),
      env,
      ctx2,
    );
    expect(fetchJobRes.status).toBe(200);
    const jobPayload = (await fetchJobRes.json()) as { drive_url: string; hashtag: string };
    expect(jobPayload.drive_url).toBe("https://drive.google.com/drive/folders/folder123");
    expect(jobPayload.hashtag).toBe("#PostingMisi #Cloud");
    expect(db.jobs.get(job.id)?.status).toBe("running");

    // Runner melapor selesai lewat POST /internal/job-callback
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
          elapsed_seconds: 42.5,
          files: [{ name: "video_1.mp4", size: "6.50 MB" }],
        }),
      }),
      env,
      ctx2,
    );
    expect(cbRes.status).toBe(200);
    expect(db.jobs.get(job.id)?.status).toBe("completed");
    expect(db.jobs.get(job.id)?.elapsed_seconds).toBe(42.5);
  });
});
