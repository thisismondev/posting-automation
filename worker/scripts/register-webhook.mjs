import fs from "node:fs";
import path from "node:path";

const WORKER_BASE_URL =
  process.env.WORKER_BASE_URL || "https://posting-misi-bot.raqhib-ataillah.workers.dev";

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

const devVars = loadDevVars(path.resolve(process.cwd(), ".dev.vars"));
const botToken = process.env.TELEGRAM_BOT_TOKEN || devVars.TELEGRAM_BOT_TOKEN;
const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET || devVars.TELEGRAM_WEBHOOK_SECRET;

if (!botToken || !webhookSecret) {
  console.error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_WEBHOOK_SECRET in env or worker/.dev.vars");
  process.exit(1);
}

// 1. Verify /health
const healthResp = await fetch(`${WORKER_BASE_URL}/health`);
const healthJson = await healthResp.json();
console.log("Health check:", healthResp.status, JSON.stringify(healthJson));
if (!healthResp.ok || !healthJson.ok) {
  process.exit(1);
}

// 2. Verify unauthorized webhook rejected (401)
const unauthResp = await fetch(`${WORKER_BASE_URL}/telegram/webhook`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ update_id: 0 }),
});
console.log("Webhook unauthorized check (expect 401):", unauthResp.status);
if (unauthResp.status !== 401) {
  process.exit(1);
}

// 3. Register Telegram webhook with secret_token + callback_query support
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

// 4. Register slash command menu (Opsi A)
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
