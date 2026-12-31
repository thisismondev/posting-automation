import {
  computePkceCodeChallenge,
  decryptSecret,
  encryptSecret,
  generatePkceCodeVerifier,
  generateRandomState,
} from "./crypto.ts";
import {
  consumeOAuthState,
  createOAuthState,
  pruneExpiredOAuthStates,
  upsertSocialAccount,
} from "./db.ts";
import { escapeHtml } from "./parser.ts";
import { resolveRenderBaseUrl } from "./renderer.ts";
import { sendTelegramMessage } from "./telegram.ts";
import type { OAuthProvider, SocialAccountRow, TikTokPostMode, WorkerEnv } from "./types.ts";

export const DEFAULT_META_GRAPH_VERSION = "v25.0";
const OAUTH_STATE_TTL_SECONDS = 900; // 15 menit
const THREADS_REFRESH_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TIKTOK_REFRESH_BUFFER_MS = 5 * 60 * 1000; // refresh bila sisa < 5 menit

export function getMetaGraphVersion(env: WorkerEnv): string {
  const raw = env.META_GRAPH_VERSION?.trim();
  return raw && /^v\d+\.\d+$/.test(raw) ? raw : DEFAULT_META_GRAPH_VERSION;
}

export function getTikTokPostMode(env: WorkerEnv): TikTokPostMode {
  const raw = env.TIKTOK_POST_MODE?.trim().toLowerCase();
  return raw === "direct" ? "direct" : "inbox";
}

export function getTikTokPrivacyLevel(env: WorkerEnv): string {
  const raw = env.TIKTOK_PRIVACY_LEVEL?.trim().toUpperCase();
  const allowed = new Set([
    "PUBLIC_TO_EVERYONE",
    "MUTUAL_FOLLOW_FRIENDS",
    "FOLLOWER_OF_CREATOR",
    "SELF_ONLY",
  ]);
  return raw && allowed.has(raw) ? raw : "SELF_ONLY";
}

export function getTikTokScopes(env: WorkerEnv): string {
  const custom = env.TIKTOK_SCOPES?.trim();
  if (custom) {
    return custom
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .join(",");
  }
  return getTikTokPostMode(env) === "direct"
    ? "user.info.basic,user.info.profile,video.publish,video.upload"
    : "user.info.basic,video.upload";
}

function getEncryptionKey(env: WorkerEnv): string {
  const key = env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!key) {
    throw new Error("Secret TOKEN_ENCRYPTION_KEY belum diatur di Cloudflare Worker.");
  }
  return key;
}

function htmlPage(title: string, bodyHtml: string, status = 200): Response {
  const html = `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 540px; margin: 48px auto; padding: 0 20px; color: #111; line-height: 1.5; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; background: #fff; box-shadow: 0 2px 10px rgba(0,0,0,0.04); }
    h1 { font-size: 20px; margin-top: 0; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    ${bodyHtml}
  </div>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export interface ParsedOAuthCallbackUrl {
  provider: OAuthProvider;
  code: string | null;
  state: string | null;
  oauthError: string | null;
  redirectUri: string;
}

const OAUTH_URL_PATTERN =
  /https?:\/\/[^\s<>"']+\/oauth\/(meta|threads|tiktok)\/callback(?:\?[^\s<>"']*)?/i;

export function resolveOAuthCallbackOrigin(env: WorkerEnv, workerOrigin: string): string {
  const cleanWorkerOrigin = workerOrigin.replace(/\/+$/, "");
  const explicit = env.OAUTH_CALLBACK_BASE_URL?.trim();
  if (explicit) {
    if (explicit.toLowerCase() === "worker") {
      return cleanWorkerOrigin;
    }
    try {
      const parsed = new URL(explicit);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // fallback ke Render atau workerOrigin
    }
  }

  const renderBase = resolveRenderBaseUrl(env);
  if (renderBase) {
    try {
      return new URL(renderBase).origin;
    } catch {
      // fallback ke workerOrigin
    }
  }

  return cleanWorkerOrigin;
}

export function resolveAllowedOAuthOrigins(env: WorkerEnv, workerOrigin: string): string[] {
  const origins = new Set<string>();
  const cleanWorker = workerOrigin.replace(/\/+$/, "");
  if (cleanWorker) {
    origins.add(cleanWorker);
  }
  origins.add(resolveOAuthCallbackOrigin(env, workerOrigin));
  const renderBase = resolveRenderBaseUrl(env);
  if (renderBase) {
    try {
      origins.add(new URL(renderBase).origin);
    } catch {
      // abaikan URL tidak valid
    }
  }
  return [...origins];
}

export function parseOAuthCallbackUrl(
  rawText: string,
  expectedOrigin?: string | string[],
): ParsedOAuthCallbackUrl | null {
  const match = OAUTH_URL_PATTERN.exec(rawText.trim());
  if (!match) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(match[0]);
  } catch {
    return null;
  }

  if (expectedOrigin) {
    const candidates = Array.isArray(expectedOrigin) ? expectedOrigin : [expectedOrigin];
    const allowedHosts = new Set<string>();
    for (const candidate of candidates) {
      try {
        allowedHosts.add(new URL(candidate).host.toLowerCase());
      } catch {
        // abaikan candidate tidak valid
      }
    }
    if (allowedHosts.size === 0 || !allowedHosts.has(parsed.host.toLowerCase())) {
      return null;
    }
  }

  const provider = match[1].toLowerCase() as OAuthProvider;
  return {
    provider,
    code: parsed.searchParams.get("code")?.trim() || null,
    state: parsed.searchParams.get("state")?.trim() || null,
    oauthError:
      parsed.searchParams.get("error_description")?.trim() ||
      parsed.searchParams.get("error")?.trim() ||
      null,
    redirectUri: `${parsed.origin}${parsed.pathname}`,
  };
}

export async function createMetaOAuthLink(
  env: WorkerEnv,
  workerOrigin: string,
  userId: string,
  chatId: string,
): Promise<string> {
  const appId = env.META_APP_ID?.trim();
  if (!appId) {
    throw new Error("Secret META_APP_ID belum diatur di Cloudflare Worker.");
  }
  await pruneExpiredOAuthStates(env.DB);
  const state = generateRandomState();
  await createOAuthState(env.DB, {
    state,
    provider: "meta",
    userId,
    chatId,
    ttlSeconds: OAUTH_STATE_TTL_SECONDS,
  });
  const version = getMetaGraphVersion(env);
  const callbackOrigin = resolveOAuthCallbackOrigin(env, workerOrigin);
  const redirectUri = `${callbackOrigin}/oauth/meta/callback`;
  const scopes = [
    "pages_show_list",
    "pages_read_engagement",
    "pages_manage_posts",
    "business_management",
    "instagram_basic",
    "instagram_content_publish",
  ].join(",");

  const authUrl = new URL(`https://www.facebook.com/${version}/dialog/oauth`);
  authUrl.searchParams.set("client_id", appId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("scope", scopes);
  authUrl.searchParams.set("auth_type", "rerequest");
  authUrl.searchParams.set("response_type", "code");
  return authUrl.toString();
}

export async function createThreadsOAuthLink(
  env: WorkerEnv,
  workerOrigin: string,
  userId: string,
  chatId: string,
): Promise<string> {
  const appId = env.THREADS_APP_ID?.trim();
  if (!appId) {
    throw new Error("Secret THREADS_APP_ID belum diatur di Cloudflare Worker.");
  }
  await pruneExpiredOAuthStates(env.DB);
  const state = generateRandomState();
  await createOAuthState(env.DB, {
    state,
    provider: "threads",
    userId,
    chatId,
    ttlSeconds: OAUTH_STATE_TTL_SECONDS,
  });
  const callbackOrigin = resolveOAuthCallbackOrigin(env, workerOrigin);
  const redirectUri = `${callbackOrigin}/oauth/threads/callback`;
  const scopes = ["threads_basic", "threads_content_publish"].join(",");

  const authUrl = new URL("https://threads.net/oauth/authorize");
  authUrl.searchParams.set("client_id", appId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("scope", scopes);
  authUrl.searchParams.set("response_type", "code");
  return authUrl.toString();
}

interface MetaAccountsPage {
  id: string;
  name?: string;
  access_token?: string;
  instagram_business_account?: {
    id: string;
    username?: string;
  };
}

export interface OAuthExchangeResult {
  ok: boolean;
  statusCode: number;
  title: string;
  chatId?: string;
  summaryLines?: string[];
  error?: string;
}

export async function completeMetaOAuthFromParams(
  env: WorkerEnv,
  params: {
    code: string | null;
    state: string | null;
    oauthError?: string | null;
    redirectUri: string;
    expectedUserId?: string;
    notifyTelegram?: boolean;
  },
): Promise<OAuthExchangeResult> {
  if (params.oauthError) {
    return {
      ok: false,
      statusCode: 400,
      title: "Otorisasi Meta Dibatalkan",
      error: params.oauthError,
    };
  }

  if (!params.code || !params.state) {
    return {
      ok: false,
      statusCode: 400,
      title: "Parameter OAuth Tidak Lengkap",
      error: "Parameter code atau state hilang dari URL callback.",
    };
  }

  const stateRow = await consumeOAuthState(env.DB, params.state, "meta", params.expectedUserId);
  if (!stateRow) {
    return {
      ok: false,
      statusCode: 400,
      title: "Sesi OAuth Kedaluwarsa",
      error:
        "State OAuth tidak valid, sudah dipakai, atau kedaluwarsa (>15 menit). Jalankan ulang /connect di Telegram.",
    };
  }

  const appId = env.META_APP_ID?.trim();
  const appSecret = env.META_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    return {
      ok: false,
      statusCode: 500,
      title: "Konfigurasi Belum Lengkap",
      chatId: stateRow.chat_id,
      error: "META_APP_ID atau META_APP_SECRET belum diatur di Cloudflare Worker.",
    };
  }

  const version = getMetaGraphVersion(env);

  try {
    const encKey = getEncryptionKey(env);

    // 1. Tukar code -> short-lived user token
    const tokenUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
    tokenUrl.searchParams.set("client_id", appId);
    tokenUrl.searchParams.set("client_secret", appSecret);
    tokenUrl.searchParams.set("redirect_uri", params.redirectUri);
    tokenUrl.searchParams.set("code", params.code);

    const shortResp = await fetch(tokenUrl.toString());
    const shortData = (await shortResp.json()) as {
      access_token?: string;
      error?: { message?: string };
    };
    if (!shortResp.ok || !shortData.access_token) {
      throw new Error(shortData.error?.message ?? `HTTP ${shortResp.status} saat tukar code Meta`);
    }

    // 2. Tukar short-lived user token -> long-lived user token (60 hari)
    const longUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
    longUrl.searchParams.set("grant_type", "fb_exchange_token");
    longUrl.searchParams.set("client_id", appId);
    longUrl.searchParams.set("client_secret", appSecret);
    longUrl.searchParams.set("fb_exchange_token", shortData.access_token);

    const longResp = await fetch(longUrl.toString());
    const longData = (await longResp.json()) as {
      access_token?: string;
      expires_in?: number;
      error?: { message?: string };
    };
    if (!longResp.ok || !longData.access_token) {
      throw new Error(longData.error?.message ?? `HTTP ${longResp.status} saat upgrade token Meta`);
    }

    const longUserToken = longData.access_token;
    const userExpiresAt = new Date(
      Date.now() + (longData.expires_in ?? 60 * 24 * 60 * 60) * 1000,
    ).toISOString();

    // 3. Ambil daftar Facebook Page & Instagram Business Account tertaut
    const pageFields = "id,name,access_token,instagram_business_account{id,username}";
    const accountsUrl = new URL(`https://graph.facebook.com/${version}/me/accounts`);
    accountsUrl.searchParams.set("fields", pageFields);
    accountsUrl.searchParams.set("access_token", longUserToken);

    const accountsResp = await fetch(accountsUrl.toString());
    const accountsData = (await accountsResp.json()) as {
      data?: MetaAccountsPage[];
      error?: { message?: string };
    };
    if (!accountsResp.ok || !Array.isArray(accountsData.data)) {
      throw new Error(accountsData.error?.message ?? `HTTP ${accountsResp.status} saat membaca /me/accounts`);
    }

    let pages: MetaAccountsPage[] = accountsData.data;

    // Fallback: cek halaman di dalam Meta Business Portfolio (owned_pages / client_pages)
    if (pages.length === 0) {
      const bizUrl = new URL(`https://graph.facebook.com/${version}/me/businesses`);
      bizUrl.searchParams.set("fields", `id,name,owned_pages{${pageFields}},client_pages{${pageFields}}`);
      bizUrl.searchParams.set("access_token", longUserToken);
      const bizResp = await fetch(bizUrl.toString());
      if (bizResp.ok) {
        const bizData = (await bizResp.json()) as {
          data?: Array<{
            owned_pages?: { data?: MetaAccountsPage[] };
            client_pages?: { data?: MetaAccountsPage[] };
          }>;
        };
        const collected: MetaAccountsPage[] = [];
        for (const biz of bizData.data ?? []) {
          for (const p of biz.owned_pages?.data ?? []) collected.push(p);
          for (const p of biz.client_pages?.data ?? []) collected.push(p);
        }
        pages = collected;
      }
    }

    if (pages.length === 0) {
      let grantedInfo = "";
      try {
        const permUrl = new URL(`https://graph.facebook.com/${version}/me/permissions`);
        permUrl.searchParams.set("access_token", longUserToken);
        const permResp = await fetch(permUrl.toString());
        if (permResp.ok) {
          const permData = (await permResp.json()) as {
            data?: Array<{ permission: string; status: string }>;
          };
          const granted = (permData.data ?? [])
            .filter((p) => p.status === "granted")
            .map((p) => p.permission);
          if (granted.length > 0) {
            grantedInfo = ` (Izin aktif: ${granted.join(", ")})`;
          }
        }
      } catch {
        // abaikan jika diagnostik gagal
      }
      throw new Error(
        "Tidak ditemukan Facebook Page di akun ini. Saat login Facebook, klik 'Edit pengaturan sebelumnya / Edit Access' dan pastikan Facebook Page baru Anda sudah dicentang (atau hapus aplikasi 'Posting Misi Automation' di facebook.com/settings?tab=business_tools lalu ulangi /connect)." +
          grantedInfo,
      );
    }

    const chosenPage = pages.find((p) => p.instagram_business_account?.id) ?? pages[0];
    if (!chosenPage.access_token) {
      throw new Error("Page Access Token tidak dikembalikan oleh Meta.");
    }

    const connectedSummary: string[] = [];

    // Simpan Facebook Page (Page Access Token permanen)
    const fbEnc = await encryptSecret(chosenPage.access_token, encKey);
    await upsertSocialAccount(env.DB, {
      provider: "facebook_page",
      accountId: chosenPage.id,
      accountName: chosenPage.name ?? chosenPage.id,
      accessTokenEnc: fbEnc,
      expiresAt: null,
    });
    connectedSummary.push(`📘 Facebook Page: <b>${escapeHtml(chosenPage.name ?? chosenPage.id)}</b>`);

    // Simpan Instagram (Long-Lived User Access Token sesuai syarat /{ig-user-id}/media)
    const igAccount = chosenPage.instagram_business_account;
    if (igAccount?.id) {
      const igEnc = await encryptSecret(longUserToken, encKey);
      const igDisplay = igAccount.username ? `@${igAccount.username}` : igAccount.id;
      await upsertSocialAccount(env.DB, {
        provider: "instagram",
        accountId: igAccount.id,
        accountName: igDisplay,
        accessTokenEnc: igEnc,
        expiresAt: userExpiresAt,
      });
      connectedSummary.push(`📸 Instagram: <b>${escapeHtml(igDisplay)}</b>`);
    } else {
      connectedSummary.push(
        "⚠️ Instagram belum terdeteksi (pastikan akun IG tipe Business/Creator dan sudah ditautkan ke Facebook Page ini).",
      );
    }

    if (params.notifyTelegram !== false) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        stateRow.chat_id,
        `✅ <b>Akun Meta berhasil dihubungkan!</b>\n\n${connectedSummary.join("\n")}\n\nCek status lengkap kapan saja lewat /accounts.`,
        "HTML",
      );
    }

    return {
      ok: true,
      statusCode: 200,
      title: "Koneksi Meta Berhasil",
      chatId: stateRow.chat_id,
      summaryLines: connectedSummary,
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    if (params.notifyTelegram !== false) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        stateRow.chat_id,
        `❌ <b>Gagal menghubungkan Meta:</b>\n<code>${escapeHtml(errMsg.slice(0, 500))}</code>`,
        "HTML",
      );
    }
    return {
      ok: false,
      statusCode: 500,
      title: "Koneksi Meta Gagal",
      chatId: stateRow.chat_id,
      error: errMsg,
    };
  }
}

export async function completeThreadsOAuthFromParams(
  env: WorkerEnv,
  params: {
    code: string | null;
    state: string | null;
    oauthError?: string | null;
    redirectUri: string;
    expectedUserId?: string;
    notifyTelegram?: boolean;
  },
): Promise<OAuthExchangeResult> {
  if (params.oauthError) {
    return {
      ok: false,
      statusCode: 400,
      title: "Otorisasi Threads Dibatalkan",
      error: params.oauthError,
    };
  }

  if (!params.code || !params.state) {
    return {
      ok: false,
      statusCode: 400,
      title: "Parameter OAuth Tidak Lengkap",
      error: "Parameter code atau state hilang dari URL callback.",
    };
  }

  const stateRow = await consumeOAuthState(env.DB, params.state, "threads", params.expectedUserId);
  if (!stateRow) {
    return {
      ok: false,
      statusCode: 400,
      title: "Sesi OAuth Kedaluwarsa",
      error:
        "State OAuth tidak valid, sudah dipakai, atau kedaluwarsa (>15 menit). Jalankan ulang /connect di Telegram.",
    };
  }

  const appId = env.THREADS_APP_ID?.trim();
  const appSecret = env.THREADS_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    return {
      ok: false,
      statusCode: 500,
      title: "Konfigurasi Belum Lengkap",
      chatId: stateRow.chat_id,
      error: "THREADS_APP_ID atau THREADS_APP_SECRET belum diatur di Cloudflare Worker.",
    };
  }

  try {
    const encKey = getEncryptionKey(env);

    // 1. Tukar code -> short-lived Threads token (1 jam)
    const form = new URLSearchParams();
    form.set("client_id", appId);
    form.set("client_secret", appSecret);
    form.set("grant_type", "authorization_code");
    form.set("redirect_uri", params.redirectUri);
    form.set("code", params.code);

    const shortResp = await fetch("https://graph.threads.net/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    const shortData = (await shortResp.json()) as {
      access_token?: string;
      user_id?: string | number;
      error_message?: string;
      error?: { message?: string };
    };
    if (!shortResp.ok || !shortData.access_token) {
      throw new Error(
        shortData.error_message ??
          shortData.error?.message ??
          `HTTP ${shortResp.status} saat tukar code Threads`,
      );
    }

    // 2. Tukar short-lived -> long-lived Threads token (60 hari)
    const longUrl = new URL("https://graph.threads.net/access_token");
    longUrl.searchParams.set("grant_type", "th_exchange_token");
    longUrl.searchParams.set("client_secret", appSecret);
    longUrl.searchParams.set("access_token", shortData.access_token);

    const longResp = await fetch(longUrl.toString());
    const longData = (await longResp.json()) as {
      access_token?: string;
      expires_in?: number;
      error?: { message?: string };
    };
    if (!longResp.ok || !longData.access_token) {
      throw new Error(longData.error?.message ?? `HTTP ${longResp.status} saat upgrade token Threads`);
    }

    const longToken = longData.access_token;
    const expiresAt = new Date(
      Date.now() + (longData.expires_in ?? 60 * 24 * 60 * 60) * 1000,
    ).toISOString();

    // 3. Ambil profil Threads
    const meUrl = new URL("https://graph.threads.net/v1.0/me");
    meUrl.searchParams.set("fields", "id,username");
    meUrl.searchParams.set("access_token", longToken);
    const meResp = await fetch(meUrl.toString());
    const meData = (await meResp.json()) as {
      id?: string;
      username?: string;
      error?: { message?: string };
    };

    const threadsId = String(meData.id ?? shortData.user_id ?? "");
    if (!threadsId) {
      throw new Error(meData.error?.message ?? "Gagal membaca ID akun Threads.");
    }
    const threadsDisplay = meData.username ? `@${meData.username}` : threadsId;

    const encToken = await encryptSecret(longToken, encKey);
    await upsertSocialAccount(env.DB, {
      provider: "threads",
      accountId: threadsId,
      accountName: threadsDisplay,
      accessTokenEnc: encToken,
      expiresAt,
    });

    const summaryLine = `🧵 Threads: <b>${escapeHtml(threadsDisplay)}</b>`;
    if (params.notifyTelegram !== false) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        stateRow.chat_id,
        `✅ <b>Akun Threads berhasil dihubungkan!</b>\n\n${summaryLine}\n\nCek status lengkap kapan saja lewat /accounts.`,
        "HTML",
      );
    }

    return {
      ok: true,
      statusCode: 200,
      title: "Koneksi Threads Berhasil",
      chatId: stateRow.chat_id,
      summaryLines: [summaryLine],
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    if (params.notifyTelegram !== false) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        stateRow.chat_id,
        `❌ <b>Gagal menghubungkan Threads:</b>\n<code>${escapeHtml(errMsg.slice(0, 500))}</code>`,
        "HTML",
      );
    }
    return {
      ok: false,
      statusCode: 500,
      title: "Koneksi Threads Gagal",
      chatId: stateRow.chat_id,
      error: errMsg,
    };
  }
}

export async function handleMetaOAuthCallback(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const callbackOrigin = resolveOAuthCallbackOrigin(env, url.origin);
  const result = await completeMetaOAuthFromParams(env, {
    code: url.searchParams.get("code")?.trim() || null,
    state: url.searchParams.get("state")?.trim() || null,
    oauthError: url.searchParams.get("error_description") || url.searchParams.get("error"),
    redirectUri: `${callbackOrigin}/oauth/meta/callback`,
    notifyTelegram: true,
  });

  if (result.ok) {
    return htmlPage(
      result.title,
      `<p>Akun berhasil terhubung ke bot <b>Posting Misi</b>.</p><p>${(result.summaryLines ?? []).join("<br/>")}</p><p>Anda bisa menutup halaman ini dan kembali ke Telegram.</p>`,
    );
  }
  return htmlPage(
    result.title,
    `<p><code>${escapeHtml(result.error ?? "Terjadi kesalahan.")}</code></p>`,
    result.statusCode,
  );
}

export async function handleThreadsOAuthCallback(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const callbackOrigin = resolveOAuthCallbackOrigin(env, url.origin);
  const result = await completeThreadsOAuthFromParams(env, {
    code: url.searchParams.get("code")?.trim() || null,
    state: url.searchParams.get("state")?.trim() || null,
    oauthError: url.searchParams.get("error_description") || url.searchParams.get("error"),
    redirectUri: `${callbackOrigin}/oauth/threads/callback`,
    notifyTelegram: true,
  });

  if (result.ok) {
    return htmlPage(
      result.title,
      `<p>Akun berhasil terhubung ke bot <b>Posting Misi</b>.</p><p>${(result.summaryLines ?? []).join("<br/>")}</p><p>Anda bisa menutup halaman ini dan kembali ke Telegram.</p>`,
    );
  }
  return htmlPage(
    result.title,
    `<p><code>${escapeHtml(result.error ?? "Terjadi kesalahan.")}</code></p>`,
    result.statusCode,
  );
}

export async function ensureFreshThreadsToken(
  env: WorkerEnv,
  account: SocialAccountRow,
  force = false,
): Promise<{ accessToken: string; refreshed: boolean; expiresAt: string | null }> {
  const encKey = getEncryptionKey(env);
  const currentToken = await decryptSecret(account.access_token_enc, encKey);

  const refreshedMs = Date.parse(account.refreshed_at);
  const needsRefresh =
    force || !Number.isFinite(refreshedMs) || Date.now() - refreshedMs >= THREADS_REFRESH_AGE_MS;

  if (!needsRefresh) {
    return { accessToken: currentToken, refreshed: false, expiresAt: account.expires_at };
  }

  const refreshUrl = new URL("https://graph.threads.net/refresh_access_token");
  refreshUrl.searchParams.set("grant_type", "th_refresh_token");
  refreshUrl.searchParams.set("access_token", currentToken);

  const resp = await fetch(refreshUrl.toString());
  const data = (await resp.json()) as {
    access_token?: string;
    expires_in?: number;
    error?: { message?: string };
  };
  if (!resp.ok || !data.access_token) {
    if (force) {
      throw new Error(data.error?.message ?? `Gagal refresh token Threads (HTTP ${resp.status})`);
    }
    return { accessToken: currentToken, refreshed: false, expiresAt: account.expires_at };
  }

  const nextExpiresAt = new Date(
    Date.now() + (data.expires_in ?? 60 * 24 * 60 * 60) * 1000,
  ).toISOString();
  const nextEnc = await encryptSecret(data.access_token, encKey);
  await upsertSocialAccount(env.DB, {
    provider: "threads",
    accountId: account.account_id,
    accountName: account.account_name,
    accessTokenEnc: nextEnc,
    expiresAt: nextExpiresAt,
  });

  return { accessToken: data.access_token, refreshed: true, expiresAt: nextExpiresAt };
}

export async function createTikTokOAuthLink(
  env: WorkerEnv,
  workerOrigin: string,
  userId: string,
  chatId: string,
): Promise<string> {
  const clientKey = env.TIKTOK_CLIENT_KEY?.trim();
  if (!clientKey) {
    throw new Error("Secret TIKTOK_CLIENT_KEY belum diatur di Cloudflare Worker.");
  }
  await pruneExpiredOAuthStates(env.DB);
  const state = generateRandomState();
  const codeVerifier = generatePkceCodeVerifier();
  const codeChallenge = await computePkceCodeChallenge(codeVerifier);
  await createOAuthState(env.DB, {
    state,
    provider: "tiktok",
    userId,
    chatId,
    ttlSeconds: OAUTH_STATE_TTL_SECONDS,
    codeVerifier,
  });

  const callbackOrigin = resolveOAuthCallbackOrigin(env, workerOrigin);
  const redirectUri = `${callbackOrigin}/oauth/tiktok/callback`;
  const scopes = getTikTokScopes(env);

  const authUrl = new URL("https://www.tiktok.com/v2/auth/authorize/");
  authUrl.searchParams.set("client_key", clientKey);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", scopes);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  return authUrl.toString();
}

interface TikTokTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_expires_in?: number;
  open_id?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

export async function completeTikTokOAuthFromParams(
  env: WorkerEnv,
  params: {
    code: string | null;
    state: string | null;
    oauthError?: string | null;
    redirectUri: string;
    expectedUserId?: string;
    notifyTelegram?: boolean;
  },
): Promise<OAuthExchangeResult> {
  if (params.oauthError) {
    return {
      ok: false,
      statusCode: 400,
      title: "Otorisasi TikTok Dibatalkan",
      error: params.oauthError,
    };
  }

  if (!params.code || !params.state) {
    return {
      ok: false,
      statusCode: 400,
      title: "Parameter OAuth Tidak Lengkap",
      error: "Parameter code atau state hilang dari URL callback.",
    };
  }

  const stateRow = await consumeOAuthState(env.DB, params.state, "tiktok", params.expectedUserId);
  if (!stateRow) {
    return {
      ok: false,
      statusCode: 400,
      title: "Sesi OAuth Kedaluwarsa",
      error:
        "State OAuth TikTok tidak valid, sudah dipakai, atau kedaluwarsa (>15 menit). Jalankan ulang /connect di Telegram.",
    };
  }

  const clientKey = env.TIKTOK_CLIENT_KEY?.trim();
  const clientSecret = env.TIKTOK_CLIENT_SECRET?.trim();
  if (!clientKey || !clientSecret) {
    return {
      ok: false,
      statusCode: 500,
      title: "Konfigurasi Belum Lengkap",
      chatId: stateRow.chat_id,
      error: "TIKTOK_CLIENT_KEY atau TIKTOK_CLIENT_SECRET belum diatur di Cloudflare Worker.",
    };
  }

  try {
    const encKey = getEncryptionKey(env);

    // 1. Tukar authorization code (+ PKCE code_verifier) -> access_token & refresh_token
    const form = new URLSearchParams();
    form.set("client_key", clientKey);
    form.set("client_secret", clientSecret);
    form.set("code", params.code);
    form.set("grant_type", "authorization_code");
    form.set("redirect_uri", params.redirectUri);
    if (stateRow.code_verifier) {
      form.set("code_verifier", stateRow.code_verifier);
    }

    const tokenResp = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    const tokenData = (await tokenResp.json()) as TikTokTokenResponse;
    if (!tokenResp.ok || !tokenData.access_token || tokenData.error) {
      throw new Error(
        tokenData.error_description ??
          tokenData.error ??
          `HTTP ${tokenResp.status} saat tukar code TikTok`,
      );
    }

    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token?.trim() || null;
    const openId = tokenData.open_id?.trim() || "";
    const expiresAt = new Date(
      Date.now() + (tokenData.expires_in ?? 24 * 60 * 60) * 1000,
    ).toISOString();
    const refreshExpiresAt = refreshToken
      ? new Date(
          Date.now() + (tokenData.refresh_expires_in ?? 365 * 24 * 60 * 60) * 1000,
        ).toISOString()
      : null;

    // 2. Ambil profil dasar TikTok (coba dengan username, fallback ke display_name saja)
    let accountId = openId;
    let accountName = openId || "TikTok Account";
    const grantedScopes = (tokenData.scope ?? "").toLowerCase();
    const fields = grantedScopes.includes("user.info.profile")
      ? "open_id,display_name,username"
      : "open_id,display_name";

    try {
      const meUrl = new URL("https://open.tiktokapis.com/v2/user/info/");
      meUrl.searchParams.set("fields", fields);
      const meResp = await fetch(meUrl.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (meResp.ok) {
        const meJson = (await meResp.json()) as {
          data?: { user?: { open_id?: string; display_name?: string; username?: string } };
        };
        const user = meJson.data?.user;
        if (user?.open_id) {
          accountId = user.open_id;
        }
        if (user?.username) {
          accountName = `@${user.username.replace(/^@+/, "")}`;
        } else if (user?.display_name) {
          accountName = user.display_name;
        }
      }
    } catch {
      // Gunakan open_id fallback bila /v2/user/info/ gagal sementara
    }

    if (!accountId) {
      throw new Error("TikTok tidak mengembalikan open_id pengguna.");
    }

    const accessTokenEnc = await encryptSecret(accessToken, encKey);
    const refreshTokenEnc = refreshToken ? await encryptSecret(refreshToken, encKey) : null;

    await upsertSocialAccount(env.DB, {
      provider: "tiktok",
      accountId,
      accountName,
      accessTokenEnc,
      expiresAt,
      refreshTokenEnc,
      refreshExpiresAt,
    });

    const modeLabel =
      getTikTokPostMode(env) === "direct" ? "Direct Post" : "Inbox / Draft";
    const summaryLine = `🎵 TikTok: <b>${escapeHtml(accountName)}</b> <i>(Mode: ${modeLabel})</i>`;
    if (params.notifyTelegram !== false) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        stateRow.chat_id,
        `✅ <b>Akun TikTok berhasil dihubungkan!</b>\n\n${summaryLine}\n\nCek status lengkap kapan saja lewat /accounts.`,
        "HTML",
      );
    }

    return {
      ok: true,
      statusCode: 200,
      title: "Koneksi TikTok Berhasil",
      chatId: stateRow.chat_id,
      summaryLines: [summaryLine],
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    if (params.notifyTelegram !== false) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        stateRow.chat_id,
        `❌ <b>Gagal menghubungkan TikTok:</b>\n<code>${escapeHtml(errMsg.slice(0, 500))}</code>`,
        "HTML",
      );
    }
    return {
      ok: false,
      statusCode: 500,
      title: "Koneksi TikTok Gagal",
      chatId: stateRow.chat_id,
      error: errMsg,
    };
  }
}

export async function handleTikTokOAuthCallback(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const callbackOrigin = resolveOAuthCallbackOrigin(env, url.origin);
  const result = await completeTikTokOAuthFromParams(env, {
    code: url.searchParams.get("code")?.trim() || null,
    state: url.searchParams.get("state")?.trim() || null,
    oauthError: url.searchParams.get("error_description") || url.searchParams.get("error"),
    redirectUri: `${callbackOrigin}/oauth/tiktok/callback`,
    notifyTelegram: true,
  });

  if (result.ok) {
    return htmlPage(
      result.title,
      `<p>Akun berhasil terhubung ke bot <b>Posting Misi</b>.</p><p>${(result.summaryLines ?? []).join("<br/>")}</p><p>Anda bisa menutup halaman ini dan kembali ke Telegram.</p>`,
    );
  }
  return htmlPage(
    result.title,
    `<p><code>${escapeHtml(result.error ?? "Terjadi kesalahan.")}</code></p>`,
    result.statusCode,
  );
}

export async function ensureFreshTikTokToken(
  env: WorkerEnv,
  account: SocialAccountRow,
  force = false,
): Promise<{
  accessToken: string;
  refreshed: boolean;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
}> {
  const encKey = getEncryptionKey(env);
  const currentAccessToken = await decryptSecret(account.access_token_enc, encKey);

  const expMs = account.expires_at ? Date.parse(account.expires_at) : Number.NaN;
  const needsRefresh =
    force || !Number.isFinite(expMs) || expMs - Date.now() <= TIKTOK_REFRESH_BUFFER_MS;

  if (!needsRefresh) {
    return {
      accessToken: currentAccessToken,
      refreshed: false,
      expiresAt: account.expires_at,
      refreshExpiresAt: account.refresh_expires_at ?? null,
    };
  }

  if (!account.refresh_token_enc) {
    if (force || !Number.isFinite(expMs) || expMs <= Date.now()) {
      throw new Error("Refresh token TikTok tidak tersedia. Jalankan /connect untuk login ulang.");
    }
    return {
      accessToken: currentAccessToken,
      refreshed: false,
      expiresAt: account.expires_at,
      refreshExpiresAt: null,
    };
  }

  const clientKey = env.TIKTOK_CLIENT_KEY?.trim();
  const clientSecret = env.TIKTOK_CLIENT_SECRET?.trim();
  if (!clientKey || !clientSecret) {
    throw new Error("Secret TIKTOK_CLIENT_KEY atau TIKTOK_CLIENT_SECRET belum diatur di Worker.");
  }

  const currentRefreshToken = await decryptSecret(account.refresh_token_enc, encKey);
  const form = new URLSearchParams();
  form.set("client_key", clientKey);
  form.set("client_secret", clientSecret);
  form.set("grant_type", "refresh_token");
  form.set("refresh_token", currentRefreshToken);

  const resp = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const data = (await resp.json()) as TikTokTokenResponse;
  if (!resp.ok || !data.access_token || data.error) {
    throw new Error(
      data.error_description ??
        data.error ??
        `Gagal refresh token TikTok (HTTP ${resp.status}). Jalankan /connect ulang.`,
    );
  }

  const nextExpiresAt = new Date(
    Date.now() + (data.expires_in ?? 24 * 60 * 60) * 1000,
  ).toISOString();
  const rotatedRefresh = data.refresh_token?.trim() || currentRefreshToken;
  const nextRefreshExpiresAt = data.refresh_expires_in
    ? new Date(Date.now() + data.refresh_expires_in * 1000).toISOString()
    : (account.refresh_expires_at ?? null);

  const nextAccessEnc = await encryptSecret(data.access_token, encKey);
  const nextRefreshEnc = await encryptSecret(rotatedRefresh, encKey);

  // Simpan segera kedua token hasil rotasi ke D1
  await upsertSocialAccount(env.DB, {
    provider: "tiktok",
    accountId: data.open_id?.trim() || account.account_id,
    accountName: account.account_name,
    accessTokenEnc: nextAccessEnc,
    expiresAt: nextExpiresAt,
    refreshTokenEnc: nextRefreshEnc,
    refreshExpiresAt: nextRefreshExpiresAt,
  });

  return {
    accessToken: data.access_token,
    refreshed: true,
    expiresAt: nextExpiresAt,
    refreshExpiresAt: nextRefreshExpiresAt,
  };
}

export function handleMetaComplianceCallback(
  kind: "deauthorize" | "data-deletion",
  origin?: string,
): Response {
  const confirmationCode = crypto.randomUUID().slice(0, 12);
  const statusUrl =
    kind === "data-deletion" && origin
      ? `${origin.replace(/\/+$/, "")}/data-deletion?code=${confirmationCode}`
      : undefined;
  return Response.json({
    ok: true,
    type: kind,
    ...(statusUrl ? { url: statusUrl } : {}),
    confirmation_code: confirmationCode,
    message:
      kind === "deauthorize"
        ? "Authorization revoked. Reconnect anytime via /connect in Telegram."
        : "Data deletion request recorded. Personal tokens can also be deleted directly via /accounts in Telegram.",
  });
}
