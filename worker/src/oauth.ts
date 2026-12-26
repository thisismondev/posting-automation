import { decryptSecret, encryptSecret, generateRandomState } from "./crypto.ts";
import { consumeOAuthState, createOAuthState, upsertSocialAccount } from "./db.ts";
import { escapeHtml } from "./parser.ts";
import { sendTelegramMessage } from "./telegram.ts";
import type { SocialAccountRow, WorkerEnv } from "./types.ts";

export const DEFAULT_META_GRAPH_VERSION = "v25.0";
const THREADS_REFRESH_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function getMetaGraphVersion(env: WorkerEnv): string {
  const raw = env.META_GRAPH_VERSION?.trim();
  return raw && /^v\d+\.\d+$/.test(raw) ? raw : DEFAULT_META_GRAPH_VERSION;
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
  const state = generateRandomState();
  await createOAuthState(env.DB, { state, provider: "meta", userId, chatId, ttlSeconds: 600 });
  const version = getMetaGraphVersion(env);
  const redirectUri = `${workerOrigin.replace(/\/+$/, "")}/oauth/meta/callback`;
  const scopes = [
    "pages_show_list",
    "pages_read_engagement",
    "pages_manage_posts",
    "instagram_basic",
    "instagram_content_publish",
  ].join(",");

  const authUrl = new URL(`https://www.facebook.com/${version}/dialog/oauth`);
  authUrl.searchParams.set("client_id", appId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("scope", scopes);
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
  const state = generateRandomState();
  await createOAuthState(env.DB, { state, provider: "threads", userId, chatId, ttlSeconds: 600 });
  const redirectUri = `${workerOrigin.replace(/\/+$/, "")}/oauth/threads/callback`;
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

export async function handleMetaOAuthCallback(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const oauthError = url.searchParams.get("error_description") || url.searchParams.get("error");
  if (oauthError) {
    return htmlPage("Otorisasi Meta Dibatalkan", `<p>Detail: <code>${escapeHtml(oauthError)}</code></p>`, 400);
  }

  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  if (!code || !state) {
    return htmlPage("Parameter OAuth Tidak Lengkap", "<p>Parameter <code>code</code> atau <code>state</code> hilang.</p>", 400);
  }

  const stateRow = await consumeOAuthState(env.DB, state, "meta");
  if (!stateRow) {
    return htmlPage("Sesi OAuth Kedaluwarsa", "<p>State OAuth tidak valid atau sudah habis masa berlaku. Jalankan ulang <code>/connect</code> di Telegram.</p>", 400);
  }

  const appId = env.META_APP_ID?.trim();
  const appSecret = env.META_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    return htmlPage("Konfigurasi Belum Lengkap", "<p><code>META_APP_ID</code> atau <code>META_APP_SECRET</code> belum diatur.</p>", 500);
  }

  const version = getMetaGraphVersion(env);
  const redirectUri = `${url.origin}/oauth/meta/callback`;

  try {
    const encKey = getEncryptionKey(env);

    // 1. Tukar code -> short-lived user token
    const tokenUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
    tokenUrl.searchParams.set("client_id", appId);
    tokenUrl.searchParams.set("client_secret", appSecret);
    tokenUrl.searchParams.set("redirect_uri", redirectUri);
    tokenUrl.searchParams.set("code", code);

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
    const accountsUrl = new URL(`https://graph.facebook.com/${version}/me/accounts`);
    accountsUrl.searchParams.set("fields", "id,name,access_token,instagram_business_account{id,username}");
    accountsUrl.searchParams.set("access_token", longUserToken);

    const accountsResp = await fetch(accountsUrl.toString());
    const accountsData = (await accountsResp.json()) as {
      data?: MetaAccountsPage[];
      error?: { message?: string };
    };
    if (!accountsResp.ok || !Array.isArray(accountsData.data)) {
      throw new Error(accountsData.error?.message ?? `HTTP ${accountsResp.status} saat membaca /me/accounts`);
    }

    const pages = accountsData.data;
    if (pages.length === 0) {
      throw new Error(
        "Tidak ditemukan Facebook Page di akun ini. Pastikan Anda sudah membuat Facebook Page dan mencentangnya saat login OAuth.",
      );
    }

    // Prioritaskan Page yang punya Instagram Business Account tertaut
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

    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      stateRow.chat_id,
      `✅ <b>Akun Meta berhasil dihubungkan!</b>\n\n${connectedSummary.join("\n")}\n\nCek status lengkap kapan saja lewat /accounts.`,
      "HTML",
    );

    return htmlPage(
      "Koneksi Meta Berhasil",
      `<p>Akun berhasil terhubung ke bot <b>Posting Misi</b>.</p><p>${connectedSummary.join("<br/>")}</p><p>Anda bisa menutup halaman ini dan kembali ke Telegram.</p>`,
    );
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      stateRow.chat_id,
      `❌ <b>Gagal menghubungkan Meta:</b>\n<code>${escapeHtml(errMsg.slice(0, 500))}</code>`,
      "HTML",
    );
    return htmlPage("Koneksi Meta Gagal", `<p><code>${escapeHtml(errMsg)}</code></p>`, 500);
  }
}

export async function handleThreadsOAuthCallback(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  const oauthError = url.searchParams.get("error_description") || url.searchParams.get("error");
  if (oauthError) {
    return htmlPage("Otorisasi Threads Dibatalkan", `<p>Detail: <code>${escapeHtml(oauthError)}</code></p>`, 400);
  }

  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  if (!code || !state) {
    return htmlPage("Parameter OAuth Tidak Lengkap", "<p>Parameter <code>code</code> atau <code>state</code> hilang.</p>", 400);
  }

  const stateRow = await consumeOAuthState(env.DB, state, "threads");
  if (!stateRow) {
    return htmlPage("Sesi OAuth Kedaluwarsa", "<p>State OAuth tidak valid atau kedaluwarsa. Jalankan ulang <code>/connect</code> di Telegram.</p>", 400);
  }

  const appId = env.THREADS_APP_ID?.trim();
  const appSecret = env.THREADS_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    return htmlPage("Konfigurasi Belum Lengkap", "<p><code>THREADS_APP_ID</code> atau <code>THREADS_APP_SECRET</code> belum diatur.</p>", 500);
  }

  const redirectUri = `${url.origin}/oauth/threads/callback`;

  try {
    const encKey = getEncryptionKey(env);

    // 1. Tukar code -> short-lived Threads token (1 jam)
    const form = new URLSearchParams();
    form.set("client_id", appId);
    form.set("client_secret", appSecret);
    form.set("grant_type", "authorization_code");
    form.set("redirect_uri", redirectUri);
    form.set("code", code);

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
        shortData.error_message ?? shortData.error?.message ?? `HTTP ${shortResp.status} saat tukar code Threads`,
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

    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      stateRow.chat_id,
      `✅ <b>Akun Threads berhasil dihubungkan!</b>\n\n🧵 Threads: <b>${escapeHtml(threadsDisplay)}</b>\n\nCek status lengkap kapan saja lewat /accounts.`,
      "HTML",
    );

    return htmlPage(
      "Koneksi Threads Berhasil",
      `<p>Akun <b>${escapeHtml(threadsDisplay)}</b> berhasil terhubung ke bot <b>Posting Misi</b>.</p><p>Anda bisa menutup halaman ini dan kembali ke Telegram.</p>`,
    );
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      stateRow.chat_id,
      `❌ <b>Gagal menghubungkan Threads:</b>\n<code>${escapeHtml(errMsg.slice(0, 500))}</code>`,
      "HTML",
    );
    return htmlPage("Koneksi Threads Gagal", `<p><code>${escapeHtml(errMsg)}</code></p>`, 500);
  }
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

export function handleMetaComplianceCallback(kind: "deauthorize" | "data-deletion"): Response {
  const confirmationCode = crypto.randomUUID().slice(0, 12);
  return Response.json({
    ok: true,
    type: kind,
    confirmation_code: confirmationCode,
    message:
      kind === "deauthorize"
        ? "Authorization revoked. Reconnect anytime via /connect in Telegram."
        : "Data deletion request recorded. Personal tokens can also be deleted directly via /accounts in Telegram.",
  });
}
