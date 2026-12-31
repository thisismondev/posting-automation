import { afterEach, describe, expect, it, vi } from "vitest";
import { isUserAuthorized, timingSafeSecretEqual } from "../src/auth.ts";
import { decryptSecret, encryptSecret, signMediaUrl, verifyMediaSignature } from "../src/crypto.ts";
import {
  formatPublishLinksReport,
  formatPublishStatusCard,
  formatWitaTimestamp,
} from "../src/handler.ts";
import worker from "../src/index.ts";
import { parseOAuthCallbackUrl, resolveOAuthCallbackOrigin } from "../src/oauth.ts";
import { extractDriveUrlAndOptionalHashtag, validateDriveUrl } from "../src/parser.ts";
import {
  CALLBACK_CANCEL_FLOW,
  CALLBACK_CHECK_WAKE,
  CALLBACK_PUBLISH_PREFIX,
  CALLBACK_RESET_ACTIVE_JOBS,
  CALLBACK_START_FLOW,
  buildCopyReportMarkup,
  buildCopyTextButton,
} from "../src/telegram.ts";
import type {
  JobRow,
  OAuthStateRow,
  PublishJobRow,
  SocialAccountRow,
  UserSessionRow,
  WorkerEnv,
} from "../src/types.ts";

class InMemoryR2Mock {
  objects = new Map<string, { bytes: Uint8Array; contentType: string }>();

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null,
    options?: { httpMetadata?: { contentType?: string } },
  ) {
    let bytes: Uint8Array;
    if (value instanceof ReadableStream) {
      const ab = await new Response(value).arrayBuffer();
      bytes = new Uint8Array(ab);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else {
      bytes = new Uint8Array();
    }
    this.objects.set(key, {
      bytes,
      contentType: options?.httpMetadata?.contentType ?? "application/octet-stream",
    });
    return { key, size: bytes.byteLength };
  }

  async head(key: string) {
    const item = this.objects.get(key);
    if (!item) return null;
    return {
      key,
      size: item.bytes.byteLength,
      httpMetadata: { contentType: item.contentType },
    };
  }

  async get(key: string, options?: { range?: { offset?: number; length?: number } }) {
    const item = this.objects.get(key);
    if (!item) return null;
    const offset = options?.range?.offset ?? 0;
    const length = options?.range?.length ?? item.bytes.byteLength - offset;
    const slice = item.bytes.slice(offset, offset + length);
    return {
      key,
      size: slice.byteLength,
      httpMetadata: { contentType: item.contentType },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
      }),
    };
  }

  async list(options?: { prefix?: string }) {
    const prefix = options?.prefix ?? "";
    const objects = [...this.objects.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((key) => ({ key }));
    return { objects };
  }

  async delete(keys: string | string[]) {
    const arr = Array.isArray(keys) ? keys : [keys];
    for (const k of arr) {
      this.objects.delete(k);
    }
  }
}

class InMemoryD1Mock {
  sessions = new Map<string, UserSessionRow>();
  jobs = new Map<string, JobRow>();
  oauthStates = new Map<string, OAuthStateRow>();
  socialAccounts = new Map<string, SocialAccountRow>();
  publishJobs = new Map<string, PublishJobRow>();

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
        if (sql.includes("FROM oauth_states WHERE state = ?")) {
          return (self.oauthStates.get(String(args[0])) ?? null) as T | null;
        }
        if (sql.includes("FROM social_accounts WHERE provider = ?")) {
          return (self.socialAccounts.get(String(args[0])) ?? null) as T | null;
        }
        if (sql.includes("FROM publish_jobs WHERE id = ?")) {
          return (self.publishJobs.get(String(args[0])) ?? null) as T | null;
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
        if (sql.includes("FROM social_accounts ORDER BY provider ASC")) {
          const rows = [...self.socialAccounts.values()].sort((a, b) =>
            a.provider.localeCompare(b.provider),
          );
          return { results: rows as unknown as T[] };
        }
        if (sql.includes("FROM publish_jobs WHERE render_job_id = ?")) {
          const renderJobId = String(args[0]);
          const rows = [...self.publishJobs.values()]
            .filter((pj) => pj.render_job_id === renderJobId)
            .sort((a, b) => a.created_at.localeCompare(b.created_at));
          return { results: rows as unknown as T[] };
        }
        if (sql.includes("FROM publish_jobs") && sql.includes("status = 'queued'")) {
          const limit = Number(args[0] ?? 10);
          const rows = [...self.publishJobs.values()]
            .filter((pj) => pj.status === "queued")
            .sort((a, b) => a.created_at.localeCompare(b.created_at))
            .slice(0, limit)
            .map((pj) => ({ id: pj.id }));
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
          const [status, filesJson, manifestJson, elapsedSeconds, errorMessage, updated_at, id] =
            args as [
              JobRow["status"],
              string | null,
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
          if (manifestJson !== null) job.media_manifest_json = manifestJson;
          if (elapsedSeconds !== null) job.elapsed_seconds = elapsedSeconds;
          job.error_message = errorMessage;
          job.updated_at = updated_at;
          return { meta: { changes: 1 } };
        }
        if (sql.includes("UPDATE jobs SET report_message_id = ?")) {
          const [msgId, id] = args as [number, string];
          const job = self.jobs.get(id);
          if (job) {
            job.report_message_id = msgId;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("UPDATE jobs SET publish_status_message_id = ?")) {
          const [msgId, id] = args as [number, string];
          const job = self.jobs.get(id);
          if (job) {
            job.publish_status_message_id = msgId;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("INSERT INTO oauth_states")) {
          const [state, provider, user_id, chat_id, expires_at, code_verifier] = args as [
            string,
            OAuthStateRow["provider"],
            string,
            string,
            string,
            string | null | undefined,
          ];
          self.oauthStates.set(state, {
            state,
            provider,
            user_id,
            chat_id,
            expires_at,
            code_verifier: code_verifier ?? null,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("DELETE FROM oauth_states WHERE expires_at < ?")) {
          const cutoff = String(args[0]);
          let changes = 0;
          for (const [k, row] of self.oauthStates.entries()) {
            if (row.expires_at < cutoff) {
              self.oauthStates.delete(k);
              changes += 1;
            }
          }
          return { meta: { changes } };
        }
        if (sql.includes("DELETE FROM oauth_states")) {
          const existed = self.oauthStates.delete(String(args[0]));
          return { meta: { changes: existed ? 1 : 0 } };
        }
        if (sql.includes("INSERT INTO social_accounts")) {
          const [
            provider,
            account_id,
            account_name,
            access_token_enc,
            expires_at,
            refresh_token_enc,
            refresh_expires_at,
            refreshed_at,
            updated_at,
          ] = args as [
            SocialAccountRow["provider"],
            string,
            string,
            string,
            string | null,
            string | null,
            string | null,
            string,
            string,
          ];
          self.socialAccounts.set(provider, {
            provider,
            account_id,
            account_name,
            access_token_enc,
            expires_at,
            refresh_token_enc,
            refresh_expires_at,
            refreshed_at,
            updated_at,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("DELETE FROM social_accounts")) {
          const existed = self.socialAccounts.delete(String(args[0]));
          return { meta: { changes: existed ? 1 : 0 } };
        }
        if (sql.includes("INSERT INTO publish_jobs")) {
          const [id, render_job_id, provider, created_at, updated_at] = args as [
            string,
            string,
            PublishJobRow["provider"],
            string,
            string,
          ];
          self.publishJobs.set(id, {
            id,
            render_job_id,
            provider,
            status: "queued",
            remote_post_ids_json: null,
            remote_post_urls_json: null,
            error_message: null,
            created_at,
            updated_at,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("UPDATE publish_jobs SET status = 'publishing'")) {
          const [updated_at, id] = args as [string, string];
          const pj = self.publishJobs.get(id);
          if (pj && pj.status === "queued") {
            pj.status = "publishing";
            pj.updated_at = updated_at;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        if (sql.includes("UPDATE publish_jobs") && sql.includes("remote_post_ids_json")) {
          const [status, idsJson, urlsJson, errorMessage, updated_at, id] = args as [
            PublishJobRow["status"],
            string | null,
            string | null,
            string | null,
            string,
            string,
          ];
          const pj = self.publishJobs.get(id);
          if (!pj) return { meta: { changes: 0 } };
          pj.status = status;
          if (idsJson !== null) pj.remote_post_ids_json = idsJson;
          if (urlsJson !== null) pj.remote_post_urls_json = urlsJson;
          pj.error_message = errorMessage;
          pj.updated_at = updated_at;
          return { meta: { changes: 1 } };
        }
        if (sql.includes("UPDATE publish_jobs") && sql.includes("status IN ('queued', 'publishing')")) {
          const [now, cutoff] = args as [string, string];
          let changes = 0;
          for (const pj of self.publishJobs.values()) {
            if ((pj.status === "queued" || pj.status === "publishing") && pj.updated_at < cutoff) {
              pj.status = "failed";
              pj.error_message = "Timeout: publish job melewati batas 15 menit";
              pj.updated_at = now;
              changes += 1;
            }
          }
          return { meta: { changes } };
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

  it("serves public landing, privacy policy, terms of service, and data deletion pages (GET & HEAD)", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const { ctx } = createMockCtx();

    const homeRes = await worker.fetch(new Request("https://example.workers.dev/"), env, ctx);
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get("content-type")).toContain("text/html");
    const homeHtml = await homeRes.text();
    expect(homeHtml).toContain("Posting Misi Automation");
    expect(homeHtml).toContain("https://example.workers.dev/privacy");
    expect(homeHtml).toContain("https://example.workers.dev/terms");
    expect(homeHtml).toContain("https://example.workers.dev/data-deletion");

    for (const path of ["/privacy", "/privacy-policy"]) {
      const res = await worker.fetch(new Request(`https://example.workers.dev${path}`), env, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("Privacy Policy");
      expect(html).toContain("mondostudio.dev@gmail.com");
      expect(html).toContain("TikTok");
      expect(html).toContain("Meta");
      expect(html).toContain("/data-deletion");
    }

    const headPrivacyRes = await worker.fetch(
      new Request("https://example.workers.dev/privacy", { method: "HEAD" }),
      env,
      ctx,
    );
    expect(headPrivacyRes.status).toBe(200);
    expect(headPrivacyRes.headers.get("content-type")).toContain("text/html");
    expect(await headPrivacyRes.text()).toBe("");

    for (const path of ["/terms", "/terms-of-service"]) {
      const res = await worker.fetch(new Request(`https://example.workers.dev${path}`), env, ctx);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Terms of Service");
      expect(html).toContain("TikTok");
    }

    const delRes = await worker.fetch(
      new Request("https://example.workers.dev/data-deletion?code=abc<script>123"),
      env,
      ctx,
    );
    expect(delRes.status).toBe(200);
    expect(delRes.headers.get("cache-control")).toBe("no-store");
    const delHtml = await delRes.text();
    expect(delHtml).toContain("Data Deletion Instructions");
    expect(delHtml).toContain("abc&lt;script&gt;123");
    expect(delHtml).not.toContain("<script>");

    const metaDelCb = await worker.fetch(
      new Request("https://example.workers.dev/oauth/meta/data-deletion", { method: "POST" }),
      env,
      ctx,
    );
    expect(metaDelCb.status).toBe(200);
    const metaDelJson = (await metaDelCb.json()) as {
      ok: boolean;
      url?: string;
      confirmation_code?: string;
    };
    expect(metaDelJson.ok).toBe(true);
    expect(metaDelJson.confirmation_code).toBeTruthy();
    expect(metaDelJson.url).toBe(
      `https://example.workers.dev/data-deletion?code=${metaDelJson.confirmation_code}`,
    );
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
      inline_keyboard: [[{ text: "🚀 Start", callback_data: CALLBACK_START_FLOW, style: "primary" }]],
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

  it("encrypts/decrypts tokens with AES-256-GCM and signs/verifies R2 media URLs with Range support", async () => {
    const key = "super-secret-encryption-key-32bytes";
    const enc = await encryptSecret("EAAG-token-rahasia", key);
    expect(enc.startsWith("v1:")).toBe(true);
    expect(enc).not.toContain("EAAG-token-rahasia");
    expect(await decryptSecret(enc, key)).toBe("EAAG-token-rahasia");

    const signed = await signMediaUrl({
      workerOrigin: "https://example.workers.dev",
      secret: key,
      jobId: "11111111-1111-1111-1111-111111111111",
      filename: "video_1.mp4",
      ttlSeconds: 300,
      nowUnixSeconds: 1_700_000_000,
    });
    const parsed = new URL(signed);
    const okCheck = await verifyMediaSignature({
      secret: key,
      jobId: "11111111-1111-1111-1111-111111111111",
      filename: "video_1.mp4",
      expParam: parsed.searchParams.get("exp"),
      sigParam: parsed.searchParams.get("sig"),
      nowUnixSeconds: 1_700_000_100,
    });
    expect(okCheck.ok).toBe(true);

    const expiredCheck = await verifyMediaSignature({
      secret: key,
      jobId: "11111111-1111-1111-1111-111111111111",
      filename: "video_1.mp4",
      expParam: parsed.searchParams.get("exp"),
      sigParam: parsed.searchParams.get("sig"),
      nowUnixSeconds: 1_700_000_500,
    });
    expect(expiredCheck.ok).toBe(false);

    // End-to-end R2 PUT -> signed GET + Range
    const db = new InMemoryD1Mock();
    const r2 = new InMemoryR2Mock();
    const env = createTestEnv(db, {
      MEDIA_BUCKET: r2 as unknown as R2Bucket,
      TOKEN_ENCRYPTION_KEY: key,
    });
    const { ctx } = createMockCtx();
    const jobId = "11111111-1111-1111-1111-111111111111";

    const putRes = await worker.fetch(
      new Request(`https://example.workers.dev/internal/media/${jobId}/video_1.mp4`, {
        method: "PUT",
        headers: {
          "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
          "Content-Type": "video/mp4",
        },
        body: "0123456789abcdef",
      }),
      env,
      ctx,
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { ok: boolean; signed_url?: string };
    expect(putJson.ok).toBe(true);
    expect(putJson.signed_url).toBeTypeOf("string");

    // signed_url dari respons PUT dapat langsung diambil (digunakan Telegram URL delivery)
    const directGet = await worker.fetch(new Request(putJson.signed_url!), env, ctx);
    expect(directGet.status).toBe(200);
    expect(await directGet.text()).toBe("0123456789abcdef");

    const liveSignedUrl = await signMediaUrl({
      workerOrigin: "https://example.workers.dev",
      secret: key,
      jobId,
      filename: "video_1.mp4",
      ttlSeconds: 3600,
    });

    const rangeRes = await worker.fetch(
      new Request(liveSignedUrl, {
        method: "GET",
        headers: { Range: "bytes=2-5" },
      }),
      env,
      ctx,
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Range")).toBe("bytes 2-5/16");
    expect(await rangeRes.text()).toBe("2345");
  });

  it("handles Meta & Threads OAuth, Publish All flow, exact link report format, and R2 cleanup", async () => {
    const db = new InMemoryD1Mock();
    const r2 = new InMemoryR2Mock();
    const env = createTestEnv(db, {
      MEDIA_BUCKET: r2 as unknown as R2Bucket,
      TOKEN_ENCRYPTION_KEY: "test-enc-key-meta-32",
      META_APP_ID: "meta-app-1",
      META_APP_SECRET: "meta-secret-1",
      THREADS_APP_ID: "threads-app-1",
      THREADS_APP_SECRET: "threads-secret-1",
    });

    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const renderPublishes: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("api.telegram.org")) {
          const method = url.split("/").pop() ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          tgCalls.push({ method, body });
          return Response.json({ ok: true, result: { message_id: 800 + tgCalls.length } });
        }
        if (url.includes("graph.facebook.com") && url.includes("oauth/access_token")) {
          if (url.includes("fb_exchange_token")) {
            return Response.json({ access_token: "long-user-token-ig", expires_in: 5184000 });
          }
          return Response.json({ access_token: "short-user-token" });
        }
        if (url.includes("graph.facebook.com") && url.includes("/me/accounts")) {
          return Response.json({
            data: [
              {
                id: "page_99",
                name: "Posting Misi Page",
                access_token: "perm-page-token-fb",
                instagram_business_account: { id: "ig_88", username: "postingmisi_ig" },
              },
            ],
          });
        }
        if (url === "https://graph.threads.net/oauth/access_token") {
          return Response.json({ access_token: "short-threads-token", user_id: "th_77" });
        }
        if (url.startsWith("https://graph.threads.net/access_token")) {
          return Response.json({ access_token: "long-threads-token", expires_in: 5184000 });
        }
        if (url.endsWith("/health")) {
          return Response.json({ ok: true, service: "posting-misi-renderer" });
        }
        if (url.startsWith("https://graph.threads.net/v1.0/me")) {
          return Response.json({ id: "th_77", username: "postingmisi_th" });
        }
        if (url.endsWith("/health")) {
          return Response.json({ ok: true, service: "posting-misi-renderer" });
        }
        if (url.endsWith("/publish")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { publish_job_id: string };
          renderPublishes.push(body.publish_job_id);
          return Response.json({ ok: true, queue_position: 0 }, { status: 202 });
        }
        return new Response(`unexpected ${url}`, { status: 404 });
      }),
    );

    // 1. /connect -> creates 2 OAuth states (meta + threads)
    await sendWebhook(env, {
      update_id: 600,
      message: {
        message_id: 300,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "/connect",
      },
    });
    expect(db.oauthStates.size).toBe(2);
    const metaState = [...db.oauthStates.values()].find((s) => s.provider === "meta")!;
    const threadsState = [...db.oauthStates.values()].find((s) => s.provider === "threads")!;

    // 2. Simulate Meta & Threads OAuth callbacks
    const { ctx, flush } = createMockCtx();
    const metaCb = await worker.fetch(
      new Request(
        `https://example.workers.dev/oauth/meta/callback?code=c_meta&state=${metaState.state}`,
      ),
      env,
      ctx,
    );
    expect(metaCb.status).toBe(200);

    const threadsCb = await worker.fetch(
      new Request(
        `https://example.workers.dev/oauth/threads/callback?code=c_th&state=${threadsState.state}`,
      ),
      env,
      ctx,
    );
    expect(threadsCb.status).toBe(200);
    expect(db.socialAccounts.size).toBe(3);

    // 3. Stage R2 media + completed render job
    const renderJobId = "22222222-2222-2222-2222-222222222222";
    await r2.put(`jobs/${renderJobId}/foto_1.jpg`, "img1", {
      httpMetadata: { contentType: "image/jpeg" },
    });
    await r2.put(`jobs/${renderJobId}/video_1.mp4`, "vid1", {
      httpMetadata: { contentType: "video/mp4" },
    });
    db.jobs.set(renderJobId, {
      id: renderJobId,
      user_id: "1257385840",
      chat_id: "1257385840",
      status_message_id: 301,
      drive_url: "https://drive.google.com/drive/folders/abc",
      hashtag: "#PostingMisi",
      status: "completed",
      files_json: null,
      media_manifest_json: JSON.stringify({
        photos: [
          { name: "foto_1.jpg", r2_key: `jobs/${renderJobId}/foto_1.jpg`, content_type: "image/jpeg" },
        ],
        videos: [
          { name: "video_1.mp4", r2_key: `jobs/${renderJobId}/video_1.mp4`, content_type: "video/mp4" },
        ],
      }),
      report_message_id: null,
      elapsed_seconds: 40,
      error_message: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    // 4. User clicks Publish All button
    await sendWebhook(env, {
      update_id: 601,
      callback_query: {
        id: "cb-pub-all",
        from: { id: 1257385840 },
        message: { message_id: 302, chat: { id: 1257385840 } },
        data: `${CALLBACK_PUBLISH_PREFIX}${renderJobId}:all`,
      },
    });
    expect(renderPublishes.length).toBe(3);

    // 5. Render claims each publish job & reports back permalinks
    const mockUrls: Record<string, string> = {
      facebook_page: "https://www.facebook.com/page_99/posts/1001",
      instagram: "https://www.instagram.com/reel/IGReel01/",
      threads: "https://www.threads.net/@postingmisi_th/post/THPost01",
    };

    for (const pubId of renderPublishes) {
      const claim1 = await worker.fetch(
        new Request(`https://example.workers.dev/internal/publish-jobs/${pubId}`, {
          method: "GET",
          headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
        }),
        env,
        ctx,
      );
      expect(claim1.status).toBe(200);
      await flush();
      const claimJson = (await claim1.json()) as { provider: string; access_token: string };

      // 2nd claim must return 409
      const claim2 = await worker.fetch(
        new Request(`https://example.workers.dev/internal/publish-jobs/${pubId}`, {
          method: "GET",
          headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
        }),
        env,
        ctx,
      );
      expect(claim2.status).toBe(409);

      if (claimJson.provider === "facebook_page") {
        expect(claimJson.access_token).toBe("perm-page-token-fb");
      } else if (claimJson.provider === "instagram") {
        expect(claimJson.access_token).toBe("long-user-token-ig");
      } else {
        expect(claimJson.access_token).toBe("long-threads-token");
      }

      const cbRes = await worker.fetch(
        new Request("https://example.workers.dev/internal/publish-callback", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
          },
          body: JSON.stringify({
            publish_job_id: pubId,
            status: "published",
            remote_post_ids: [`id_${claimJson.provider}`],
            remote_post_urls: [mockUrls[claimJson.provider]],
          }),
        }),
        env,
        ctx,
      );
      expect(cbRes.status).toBe(200);
    }

    // 6. Verify exact report format, copy_text button, link_preview_options, live publish status card & R2 cleanup
    const expectedReport = [
      "Instagram : https://www.instagram.com/reel/IGReel01/",
      "Tiktok : ",
      "Threads : https://www.threads.net/@postingmisi_th/post/THPost01",
      "Facebook : https://www.facebook.com/page_99/posts/1001",
    ].join("\n");

    expect(formatPublishLinksReport([...db.publishJobs.values()])).toBe(expectedReport);
    const reportCall = tgCalls.find((c) => c.body.text === expectedReport);
    expect(reportCall).toBeDefined();
    expect(reportCall?.body.link_preview_options).toEqual({ is_disabled: true });
    expect(reportCall?.body.disable_web_page_preview).toBeUndefined();
    expect(reportCall?.body.reply_markup).toEqual({
      inline_keyboard: [[{ text: "📋 Salin Rekap Link", copy_text: { text: expectedReport } }]],
    });

    // Live publish status card created & updated through publishing -> published
    expect(db.jobs.get(renderJobId)?.publish_status_message_id).toBeTypeOf("number");
    expect(
      tgCalls.some(
        (c) =>
          c.method === "editMessageText" &&
          String(c.body.text).includes("Sedang mengunggah &amp; memproses di server platform"),
      ),
    ).toBe(true);
    expect(
      tgCalls.some(
        (c) =>
          c.method === "editMessageText" &&
          String(c.body.text).includes("Publish Selesai!") &&
          String(c.body.text).includes("Buka Post"),
      ),
    ).toBe(true);
    expect(r2.objects.size).toBe(0);
  });

  it("supports Fase 1 UX: message reactions, show_alert, copy_text 256-char guard, and failed publish retry card", async () => {
    // 1. CopyTextButton 256-char guard
    expect(buildCopyTextButton("📋 Salin", "#Tag1")).toEqual({
      text: "📋 Salin",
      copy_text: { text: "#Tag1" },
    });
    expect(buildCopyTextButton("📋 Salin", "   ")).toBeNull();
    expect(buildCopyTextButton("📋 Salin", "x".repeat(257))).toBeNull();
    expect(buildCopyReportMarkup("a".repeat(257))).toBeUndefined();

    // 2. Live Publish Status Card failure rendering + retry button
    const card = formatPublishStatusCard("job-123", [
      {
        id: "p1",
        render_job_id: "job-123",
        provider: "facebook_page",
        status: "published",
        remote_post_ids_json: JSON.stringify(["fb_1"]),
        remote_post_urls_json: JSON.stringify(["https://fb.com/1"]),
        error_message: null,
        created_at: "2026-12-27T00:00:00.000Z",
        updated_at: "2026-12-27T00:00:10.000Z",
      },
      {
        id: "p2",
        render_job_id: "job-123",
        provider: "threads",
        status: "failed",
        remote_post_ids_json: null,
        remote_post_urls_json: null,
        error_message: "Token Threads kedaluwarsa",
        created_at: "2026-12-27T00:00:00.000Z",
        updated_at: "2026-12-27T00:00:12.000Z",
      },
    ]);
    expect(card.html).toContain("Ada yang Gagal");
    expect(card.html).toContain("<blockquote expandable>");
    expect(card.html).toContain("Token Threads kedaluwarsa");
    expect(JSON.stringify(card.markup)).toContain("🔁 Coba Ulang Threads");
    expect(JSON.stringify(card.markup)).toContain('"style":"primary"');

    // 3. Reactions (👀 on Drive URL, ⚡ on hashtag) + show_alert on active job lock
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db);
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        if (url.includes("api.telegram.org")) {
          tgCalls.push({ method: url.split("/").pop() ?? "", body });
          return Response.json({ ok: true, result: { message_id: 999 } });
        }
        if (url.endsWith("/render")) {
          return Response.json({ ok: true, queue_position: 0 }, { status: 202 });
        }
        return new Response("not found", { status: 404 });
      }),
    );

    db.sessions.set("1257385840", {
      user_id: "1257385840",
      chat_id: "1257385840",
      state: "ASK_DRIVE_URL",
      pending_drive_url: null,
      wake_message_id: null,
      updated_at: new Date().toISOString(),
    });

    await sendWebhook(env, {
      update_id: 700,
      message: {
        message_id: 401,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "https://drive.google.com/drive/folders/abc999",
      },
    });
    expect(
      tgCalls.some(
        (c) =>
          c.method === "setMessageReaction" &&
          c.body.message_id === 401 &&
          JSON.stringify(c.body.reaction).includes("👀"),
      ),
    ).toBe(true);

    await sendWebhook(env, {
      update_id: 701,
      message: {
        message_id: 402,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "#MisiFase1",
      },
    });
    expect(
      tgCalls.some(
        (c) =>
          c.method === "setMessageReaction" &&
          c.body.message_id === 402 &&
          JSON.stringify(c.body.reaction).includes("⚡"),
      ),
    ).toBe(true);

    // Click Start while active job exists -> answerCallbackQuery must use show_alert: true
    await sendWebhook(env, {
      update_id: 702,
      callback_query: {
        id: "cb-active-alert",
        from: { id: 1257385840 },
        message: { message_id: 403, chat: { id: 1257385840 } },
        data: CALLBACK_START_FLOW,
      },
    });
    expect(
      tgCalls.some(
        (c) =>
          c.method === "answerCallbackQuery" &&
          c.body.callback_query_id === "cb-active-alert" &&
          c.body.show_alert === true,
      ),
    ).toBe(true);
  });

  it("completes Meta and Threads OAuth when user pastes callback URL directly into Telegram chat", async () => {
    const parsedMeta = parseOAuthCallbackUrl(
      "https://example.workers.dev/oauth/meta/callback?code=abc123&state=st_meta#_=_",
      "https://example.workers.dev",
    );
    expect(parsedMeta).toEqual({
      provider: "meta",
      code: "abc123",
      state: "st_meta",
      oauthError: null,
      redirectUri: "https://example.workers.dev/oauth/meta/callback",
    });

    const parsedForeign = parseOAuthCallbackUrl(
      "https://evil.example/oauth/meta/callback?code=x&state=y",
      "https://example.workers.dev",
    );
    expect(parsedForeign).toBeNull();

    const db = new InMemoryD1Mock();
    const env = createTestEnv(db, {
      TOKEN_ENCRYPTION_KEY: "test-enc-key-paste-32",
      META_APP_ID: "meta-app-1",
      META_APP_SECRET: "meta-secret-1",
      THREADS_APP_ID: "threads-app-1",
      THREADS_APP_SECRET: "threads-secret-1",
    });

    const tgTexts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("api.telegram.org")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
          if (body.text) tgTexts.push(body.text);
          return Response.json({ ok: true, result: { message_id: 900 } });
        }
        if (url.includes("graph.facebook.com") && url.includes("oauth/access_token")) {
          if (url.includes("fb_exchange_token")) {
            return Response.json({ access_token: "long-user-ig", expires_in: 5184000 });
          }
          return Response.json({ access_token: "short-user-meta" });
        }
        if (url.includes("graph.facebook.com") && url.includes("/me/accounts")) {
          return Response.json({
            data: [
              {
                id: "page_55",
                name: "Misi Page",
                access_token: "perm-page-fb",
                instagram_business_account: { id: "ig_55", username: "misi_ig" },
              },
            ],
          });
        }
        if (url === "https://graph.threads.net/oauth/access_token") {
          return Response.json({ access_token: "short-th", user_id: "th_55" });
        }
        if (url.startsWith("https://graph.threads.net/access_token")) {
          return Response.json({ access_token: "long-th", expires_in: 5184000 });
        }
        if (url.endsWith("/health")) {
          return Response.json({ ok: true, service: "posting-misi-renderer" });
        }
        if (url.startsWith("https://graph.threads.net/v1.0/me")) {
          return Response.json({ id: "th_55", username: "misi_th" });
        }
        return new Response(`unexpected ${url}`, { status: 404 });
      }),
    );

    // 1. User runs /connect
    await sendWebhook(env, {
      update_id: 800,
      message: {
        message_id: 500,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "/connect",
      },
    });
    const metaState = [...db.oauthStates.values()].find((s) => s.provider === "meta")!;
    const threadsState = [...db.oauthStates.values()].find((s) => s.provider === "threads")!;

    // 2. User pastes Meta callback URL (with #_=_ fragment) directly into Telegram
    await sendWebhook(env, {
      update_id: 801,
      message: {
        message_id: 501,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: `https://example.workers.dev/oauth/meta/callback?code=c_meta_paste&state=${metaState.state}#_=_`,
      },
    });
    expect(db.socialAccounts.has("facebook_page")).toBe(true);
    expect(db.socialAccounts.has("instagram")).toBe(true);
    expect(tgTexts.some((t) => t.includes("Akun Meta berhasil dihubungkan"))).toBe(true);

    // 3. Replaying the exact same URL must fail (state already consumed)
    await sendWebhook(env, {
      update_id: 802,
      message: {
        message_id: 502,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: `https://example.workers.dev/oauth/meta/callback?code=c_meta_paste&state=${metaState.state}`,
      },
    });
    expect(tgTexts.some((t) => t.includes("Sesi OAuth Kedaluwarsa"))).toBe(true);

    // 4. User pastes Threads callback URL (with #_ fragment) directly into Telegram
    await sendWebhook(env, {
      update_id: 803,
      message: {
        message_id: 503,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: `https://posting-misi-renderer.onrender.com/oauth/threads/callback?code=c_th_paste&state=${threadsState.state}#_`,
      },
    });
    expect(db.socialAccounts.has("threads")).toBe(true);
    expect(tgTexts.some((t) => t.includes("Akun Threads berhasil dihubungkan"))).toBe(true);
  });

  it("uses Render proxy origin for /connect OAuth links, auto-wakes Render, and matches redirect_uri on callback", async () => {
    const db = new InMemoryD1Mock();
    const env = createTestEnv(db, {
      TOKEN_ENCRYPTION_KEY: "test-enc-key-proxy-32",
      META_APP_ID: "meta-app-1",
      META_APP_SECRET: "meta-secret-1",
      THREADS_APP_ID: "threads-app-1",
      THREADS_APP_SECRET: "threads-secret-1",
    });

    // 1. Origin resolution checks (default Render, explicit override, opt-out 'worker')
    expect(resolveOAuthCallbackOrigin(env, "https://example.workers.dev")).toBe(
      "https://posting-misi-renderer.onrender.com",
    );
    expect(
      resolveOAuthCallbackOrigin(
        { ...env, OAUTH_CALLBACK_BASE_URL: "https://oauth.custom.id/sub" },
        "https://example.workers.dev",
      ),
    ).toBe("https://oauth.custom.id");
    expect(
      resolveOAuthCallbackOrigin(
        { ...env, OAUTH_CALLBACK_BASE_URL: "worker" },
        "https://example.workers.dev",
      ),
    ).toBe("https://example.workers.dev");

    // 2. /connect saat Render waking (ping #1 timeout -> kirim pesan ⏳ -> ping #2 ready -> auto-edit 🟢)
    let healthAttempt = 0;
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const seenRedirectUris: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          healthAttempt += 1;
          if (healthAttempt === 1) {
            const err = new Error("timeout");
            err.name = "TimeoutError";
            throw err;
          }
          return Response.json({ ok: true, service: "posting-misi-renderer" });
        }
        if (url.includes("api.telegram.org")) {
          const method = url.split("/").pop() ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          tgCalls.push({ method, body });
          return Response.json({ ok: true, result: { message_id: 950 } });
        }
        if (url.includes("graph.facebook.com") && url.includes("oauth/access_token")) {
          const parsed = new URL(url);
          const redir = parsed.searchParams.get("redirect_uri");
          if (redir) seenRedirectUris.push(redir);
          if (url.includes("fb_exchange_token")) {
            return Response.json({ access_token: "long-user-proxy", expires_in: 5184000 });
          }
          return Response.json({ access_token: "short-user-proxy" });
        }
        if (url.includes("graph.facebook.com") && url.includes("/me/accounts")) {
          return Response.json({
            data: [
              {
                id: "page_proxy",
                name: "Proxy Page",
                access_token: "perm-page-proxy",
                instagram_business_account: { id: "ig_proxy", username: "proxy_ig" },
              },
            ],
          });
        }
        return new Response(`unexpected ${url}`, { status: 404 });
      }),
    );

    await sendWebhook(env, {
      update_id: 850,
      message: {
        message_id: 600,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "/connect",
      },
    });

    expect(healthAttempt).toBe(2);
    const sendMsg = tgCalls.find((c) => c.method === "sendMessage")!;
    const editMsg = tgCalls.find((c) => c.method === "editMessageText")!;
    expect(String(sendMsg.body.text)).toContain("sedang dibangunkan");
    expect(String(editMsg.body.text)).toContain("Sudah siap!");

    // Verifikasi tombol OAuth memakai redirect_uri Render (*.onrender.com)
    const buttons = (
      sendMsg.body.reply_markup as { inline_keyboard: Array<Array<{ url: string }>> }
    ).inline_keyboard.flat();
    const metaAuthUrl = new URL(buttons[0].url);
    const threadsAuthUrl = new URL(buttons[1].url);
    expect(metaAuthUrl.searchParams.get("redirect_uri")).toBe(
      "https://posting-misi-renderer.onrender.com/oauth/meta/callback",
    );
    expect(threadsAuthUrl.searchParams.get("redirect_uri")).toBe(
      "https://posting-misi-renderer.onrender.com/oauth/threads/callback",
    );

    // 3. Simulasi callback yang diteruskan Render proxy ke Worker -> token exchange pakai redirect_uri Render
    const metaState = metaAuthUrl.searchParams.get("state")!;
    const { ctx } = createMockCtx();
    const cbRes = await worker.fetch(
      new Request(
        `https://example.workers.dev/oauth/meta/callback?code=c_proxy&state=${metaState}`,
        {
          headers: {
            "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
            "X-OAuth-Proxy": "render",
          },
        },
      ),
      env,
      ctx,
    );
    expect(cbRes.status).toBe(200);
    expect(seenRedirectUris).toContain(
      "https://posting-misi-renderer.onrender.com/oauth/meta/callback",
    );
    expect(db.socialAccounts.get("facebook_page")?.account_name).toBe("Proxy Page");
    expect(db.socialAccounts.get("instagram")?.account_name).toBe("@proxy_ig");
  });

  it("handles TikTok OAuth v2 PKCE, refresh token rotation on claim, Inbox Draft status card, and Direct permalink report", async () => {
    const db = new InMemoryD1Mock();
    const r2 = new InMemoryR2Mock();
    const env = createTestEnv(db, {
      MEDIA_BUCKET: r2 as unknown as R2Bucket,
      TOKEN_ENCRYPTION_KEY: "test-enc-key-tiktok-32",
      TIKTOK_CLIENT_KEY: "tt-client-key",
      TIKTOK_CLIENT_SECRET: "tt-client-secret",
      TIKTOK_POST_MODE: "inbox",
    });

    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const seenTokenBodies: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return Response.json({ ok: true, service: "posting-misi-renderer" });
        }
        if (url.includes("api.telegram.org")) {
          const method = url.split("/").pop() ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          tgCalls.push({ method, body });
          return Response.json({ ok: true, result: { message_id: 960 + tgCalls.length } });
        }
        if (url === "https://open.tiktokapis.com/v2/oauth/token/") {
          const rawBody = String(init?.body ?? "");
          seenTokenBodies.push(rawBody);
          if (rawBody.includes("grant_type=authorization_code")) {
            return Response.json({
              access_token: "tt_access_initial",
              expires_in: 7200,
              refresh_token: "tt_refresh_v1",
              refresh_expires_in: 31536000,
              open_id: "tt_open_123",
              scope: "user.info.basic,video.upload",
            });
          }
          if (rawBody.includes("grant_type=refresh_token")) {
            expect(rawBody).toContain("refresh_token=tt_refresh_v1");
            return Response.json({
              access_token: "tt_access_rotated",
              expires_in: 7200,
              refresh_token: "tt_refresh_v2",
              refresh_expires_in: 31536000,
              open_id: "tt_open_123",
            });
          }
        }
        if (url.startsWith("https://open.tiktokapis.com/v2/user/info/")) {
          return Response.json({
            data: { user: { open_id: "tt_open_123", display_name: "Misi Creator" } },
            error: { code: "ok" },
          });
        }
        if (url.endsWith("/publish")) {
          return Response.json({ ok: true, queue_position: 0 }, { status: 202 });
        }
        return new Response(`unexpected ${url}`, { status: 404 });
      }),
    );

    // 1. /connect -> buat link TikTok dengan PKCE S256 & Render redirect_uri
    await sendWebhook(env, {
      update_id: 900,
      message: {
        message_id: 700,
        from: { id: 1257385840 },
        chat: { id: 1257385840 },
        text: "/connect",
      },
    });
    const connectMsg = tgCalls.find((c) => c.method === "sendMessage")!;
    const buttons = (
      connectMsg.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; url: string }>> }
    ).inline_keyboard.flat();
    const ttBtn = buttons.find((b) => b.text.includes("TikTok"))!;
    const ttAuthUrl = new URL(ttBtn.url);
    expect(ttAuthUrl.origin + ttAuthUrl.pathname).toBe("https://www.tiktok.com/v2/auth/authorize/");
    expect(ttAuthUrl.searchParams.get("client_key")).toBe("tt-client-key");
    expect(ttAuthUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(ttAuthUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(ttAuthUrl.searchParams.get("redirect_uri")).toBe(
      "https://posting-misi-renderer.onrender.com/oauth/tiktok/callback",
    );

    const ttState = ttAuthUrl.searchParams.get("state")!;
    const storedState = db.oauthStates.get(ttState)!;
    expect(storedState.code_verifier).toBeTruthy();

    // 2. Callback OAuth TikTok -> simpan access_token & refresh_token terenkripsi
    const { ctx } = createMockCtx();
    const cbRes = await worker.fetch(
      new Request(`https://example.workers.dev/oauth/tiktok/callback?code=tt_code_1&state=${ttState}`),
      env,
      ctx,
    );
    expect(cbRes.status).toBe(200);
    expect(seenTokenBodies[0]).toContain(`code_verifier=${storedState.code_verifier}`);

    const savedAcc = db.socialAccounts.get("tiktok")!;
    expect(savedAcc.account_id).toBe("tt_open_123");
    expect(savedAcc.account_name).toBe("Misi Creator");
    expect(savedAcc.refresh_token_enc).toBeTruthy();

    // 3. Paksa access_token kedaluwarsa -> klaim publish job harus auto-rotate refresh token
    savedAcc.expires_at = new Date(Date.now() - 60_000).toISOString();
    const renderJobId = "33333333-3333-3333-3333-333333333333";
    await r2.put(`jobs/${renderJobId}/video_1.mp4`, "video-bytes", {
      httpMetadata: { contentType: "video/mp4" },
    });
    db.jobs.set(renderJobId, {
      id: renderJobId,
      user_id: "1257385840",
      chat_id: "1257385840",
      status_message_id: 701,
      drive_url: "https://drive.google.com/drive/folders/abc",
      hashtag: "#TikTokTest",
      status: "completed",
      files_json: null,
      media_manifest_json: JSON.stringify({
        photos: [],
        videos: [
          { name: "video_1.mp4", r2_key: `jobs/${renderJobId}/video_1.mp4`, content_type: "video/mp4" },
        ],
      }),
      report_message_id: null,
      publish_status_message_id: null,
      elapsed_seconds: 10,
      error_message: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    await sendWebhook(env, {
      update_id: 901,
      callback_query: {
        id: "cb-pub-tt",
        from: { id: 1257385840 },
        message: { message_id: 702, chat: { id: 1257385840 } },
        data: `${CALLBACK_PUBLISH_PREFIX}${renderJobId}:tiktok`,
      },
    });
    const pubJob = [...db.publishJobs.values()][0]!;
    expect(pubJob.provider).toBe("tiktok");

    const claimRes = await worker.fetch(
      new Request(`https://example.workers.dev/internal/publish-jobs/${pubJob.id}`, {
        headers: { "X-Callback-Secret": env.WORKER_CALLBACK_SECRET },
      }),
      env,
      ctx,
    );
    expect(claimRes.status).toBe(200);
    const claimJson = (await claimRes.json()) as {
      access_token: string;
      tiktok_mode: string;
    };
    expect(claimJson.access_token).toBe("tt_access_rotated");
    expect(claimJson.tiktok_mode).toBe("inbox");
    // Refresh token di D1 sudah terotasi ke v2
    const rotatedRefresh = await decryptSecret(
      db.socialAccounts.get("tiktok")!.refresh_token_enc!,
      env.TOKEN_ENCRYPTION_KEY!,
    );
    expect(rotatedRefresh).toBe("tt_refresh_v2");

    // 4. Callback publish Inbox Draft (permalink kosong) -> kartu status tampilkan Inbox/Draft + R2 dibersihkan
    const pubCbRes = await worker.fetch(
      new Request("https://example.workers.dev/internal/publish-callback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
        },
        body: JSON.stringify({
          publish_job_id: pubJob.id,
          status: "published",
          remote_post_ids: ["v_inbox_001"],
          remote_post_urls: [],
        }),
      }),
      env,
      ctx,
    );
    expect(pubCbRes.status).toBe(200);
    expect(r2.objects.size).toBe(0);

    const card = formatPublishStatusCard(renderJobId, [db.publishJobs.get(pubJob.id)!]);
    expect(card.html).toContain("Inbox/Draft TikTok");

    // 5. Verifikasi formatPublishLinksReport mengisi slot Tiktok saat Direct Post punya permalink
    const directReport = formatPublishLinksReport([
      {
        id: "pj-tt-direct",
        render_job_id: renderJobId,
        provider: "tiktok",
        status: "published",
        remote_post_ids_json: JSON.stringify(["7399123"]),
        remote_post_urls_json: JSON.stringify(["https://www.tiktok.com/@misi/video/7399123"]),
        error_message: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ]);
    expect(directReport).toContain("Tiktok : https://www.tiktok.com/@misi/video/7399123");
  });
});
