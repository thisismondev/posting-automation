import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_BASE_URL =
  process.env.WORKER_BASE_URL || "https://posting-misi-bot.raqhib-ataillah.workers.dev";
const SKIP_HEALTH = process.argv.includes("--skip-health") || process.argv.includes("--commands-only");
const COMMANDS_ONLY = process.argv.includes("--commands-only");

function loadDevVars(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    vars[key] = val;
  }
  return vars;
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const devVars = {
  ...loadDevVars(path.resolve(scriptDir, "..", ".dev.vars")),
  ...loadDevVars(path.resolve(process.cwd(), ".dev.vars")),
};
const botToken = process.env.TELEGRAM_BOT_TOKEN || devVars.TELEGRAM_BOT_TOKEN;
const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET || devVars.TELEGRAM_WEBHOOK_SECRET;

if (!botToken || (!COMMANDS_ONLY && !webhookSecret)) {
  console.error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET in env or worker/.dev.vars");
  process.exit(1);
}

// 1 & 2. Verify /health and 401 check (non-fatal jika ISP lokal memblokir DNS *.workers.dev)
if (!SKIP_HEALTH) {
  try {
    const healthResp = await fetch(`${WORKER_BASE_URL}/health`, {
      signal: AbortSignal.timeout(8_000),
    });
    const healthJson = await healthResp.json();
    console.log("Health check:", healthResp.status, JSON.stringify(healthJson));
    if (!healthResp.ok || !healthJson.ok) {
      process.exit(1);
    }

    const unauthResp = await fetch(`${WORKER_BASE_URL}/telegram/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ update_id: 0 }),
      signal: AbortSignal.timeout(8_000),
    });
    console.log("Webhook unauthorized check (expect 401):", unauthResp.status);
    if (unauthResp.status !== 401) {
      process.exit(1);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.cause?.code || error.message : String(error);
    console.warn(
      `[WARN] Tidak bisa mengakses ${WORKER_BASE_URL} dari jaringan lokal (${reason}).`,
    );
    console.warn(
      "[WARN] Kemungkinan DNS ISP lokal memblokir *.workers.dev. Melanjutkan registrasi langsung ke api.telegram.org...",
    );
  }
}

// 3. Register Telegram webhook with secret_token + callback_query support
if (!COMMANDS_ONLY) {
  const webhookUrl = `${WORKER_BASE_URL}/telegram/webhook`;
  const setWhResp = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: webhookSecret,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
    }),
  });
  const setWhJson = await setWhResp.json();
  console.log("setWebhook:", setWhResp.status, JSON.stringify(setWhJson));
  if (!setWhResp.ok || !setWhJson.ok) {
    process.exit(1);
  }
}

// 4. Register slash command menu
const setCmdResp = await fetch(`https://api.telegram.org/bot${botToken}/setMyCommands`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    commands: [
      { command: "start", description: "Tampilkan tombol Start untuk buat konten" },
      { command: "connect", description: "Hubungkan akun Facebook Page, Instagram & Threads" },
      { command: "accounts", description: "Cek status koneksi & token akun medsos" },
      { command: "status", description: "Cek status render & riwayat terakhir" },
      { command: "audio", description: "Lihat daftar musik MP3 yang tersedia" },
      { command: "id", description: "Cek Telegram User ID Anda" },
      { command: "batal", description: "Batalkan proses yang sedang berjalan" },
      { command: "help", description: "Panduan penggunaan bot" },
    ],
  }),
});
const setCmdJson = await setCmdResp.json();
console.log("setMyCommands:", setCmdResp.status, JSON.stringify(setCmdJson));
if (!setCmdResp.ok || !setCmdJson.ok) {
  process.exit(1);
}

// 5. Inspect getWebhookInfo dari sisi server Telegram
const infoResp = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`);
const infoJson = await infoResp.json();
if (infoJson.ok && infoJson.result) {
  const { url, pending_update_count, last_error_message } = infoJson.result;
  console.log(
    "getWebhookInfo:",
    JSON.stringify({ url, pending_update_count, last_error_message: last_error_message ?? null }),
  );
}
