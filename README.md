# Posting Misi — Generator Konten Harian

Otomasi pembuatan aset konten harian dari folder **Google Drive** menjadi paket siap posting:
- Maksimal **2 foto acak** (`.jpg` / `.jpeg` / `.png`) siap unggah ke Facebook / Threads.
- **Video vertikal 9:16 (`1080×1920`, 15 detik, 30 fps)** dengan efek *slow zoom-in* (Ken Burns), *blurred background* tanpa distorsi (pre-composite via Pillow), dan musik `.mp3` acak + *fade out* 1 detik.
- **Hashtag *tap-to-copy*** terpisah di Telegram (serta `aset/caption.txt` pada mode lokal), dengan timestamp selesai berzona waktu **WITA (`UTC+8`)**.

Project ini dirancang **gratis (Free Tier)** dan berjalan 24/7 dengan arsitektur hybrid **Cloudflare Worker + D1 + Render Docker**, sekaligus tetap mendukung eksekusi lokal via **CLI** atau **Telegram Bot**.

---

## Ringkasan Arsitektur

```text
User Telegram
   │  (Webhook 24/7: tombol 🚀 Start, menu /, input Drive & Hashtag)
   ▼
Cloudflare Worker + D1  (worker/)
   │  1. Cek / bangunkan Render (/health)
   │  2. Simpan sesi & antrean job di D1
   │  3. Kirim trigger job (/render)
   ▼
Render Free Web Service — Docker  (Dockerfile, src/render_server.py, src/job_runner.py)
   │  1. Kirim callback /internal/renderer-ready saat selesai cold start
   │  2. Klaim job (/internal/jobs/:id) & download maks. 2 foto acak (gdown)
   │  3. Kirim foto → render & kirim video 9:16 satu per satu (Pillow + FFmpeg) → hapus file temp
   │  4. Kirim hashtag + ringkasan (WITA), lalu lapor status (/internal/job-callback)
   ▼
User Telegram menerima foto, video, dan hashtag langsung di chat
```

**Kenapa arsitektur ini cocok untuk kebutuhan Anda:**
- **Cloudflare Worker + D1** selalu aktif 24/7 tanpa *cold start*, sehingga tombol Telegram dan perintah `/` selalu merespons instan meski mesin render sedang tidur.
- **Render Free Docker** menyediakan lingkungan Linux penuh untuk **FFmpeg**, **Pillow**, dan **gdown** yang tidak bisa dijalankan di Worker, serta dioptimalkan khusus batas **512 MB RAM** (antrean 1 job sekaligus, pre-composite blur 1x, pengiriman bertahap + pembersihan file sementara tiap video).
- **Mode Lokal (`main.py`)** tetap tersedia untuk testing cepat FFmpeg/Drive di PC tanpa harus deploy ulang ke cloud.

---

## Struktur Project

```text
Posting Misi/
├── Dockerfile                   # [Prod] Image Python 3.11-slim + FFmpeg + tzdata (WITA)
├── render.yaml                  # [Prod] Blueprint Render Free Web Service & env default
├── requirements.txt             # [Prod & Dev] Dependensi inti Python (gdown, Pillow, httpx, dotenv)
├── requirements-local.txt       # [Dev/Lokal] Tambahan python-telegram-bot untuk mode bot polling lokal
├── .dockerignore                # [Prod] Kecualikan file lokal/worker dari Docker build context
├── .env.example                 # [Dev] Template environment variable lokal
├── main.py                      # [Dev/Lokal] Entry point CLI lokal (bot | cli | check)
├── audio/                       # [Prod & Dev] Koleksi musik latar .mp3 acak
├── aset/                        # [Dev/Lokal] Output mode lokal (diabaikan git)
├── src/
│   ├── config.py                # [Prod & Dev] Path, env video/FFmpeg, formatter durasi & WITA
│   ├── drive.py                 # [Prod & Dev] Validasi & download maks. 2 foto acak Google Drive
│   ├── video.py                 # [Prod & Dev] Pre-composite Pillow & render FFmpeg 9:16 hemat RAM
│   ├── render_server.py         # [Prod] HTTP server Render (/health, /audio, /render, /publish, proxy /oauth/*) + antrean
│   ├── job_runner.py            # [Prod] Eksekusi job cloud, upload bertahap ke Telegram & callback
│   ├── pipeline.py              # [Prod: check_prerequisites | Dev: generate_assets & CLI]
│   ├── telegram_bot.py          # [Dev/Lokal] Telegram Bot lokal mode polling
│   └── publishers/            # [Prod] Auto-publish Meta (FB Page, IG Reels, Threads) & TikTok Video
└── worker/
    ├── cloudflare.config.ts     # [Prod] Konfigurasi Cloudflare Worker, D1 + R2 binding & secrets
    ├── package.json             # [Prod & Dev] Script build, typecheck, test (Vitest), dev, deploy
    ├── migrations/
    │   ├── 0001_init.sql        # [Prod] Skema tabel user_sessions & jobs (D1)
    │   ├── 0002_wake_flow.sql   # [Prod] Kolom wake_message_id untuk flow wake-first
    │   └── 0003_meta_publishing.sql # [Prod] Tabel oauth_states, social_accounts, publish_jobs & R2 manifest
    ├── scripts/
    │   └── register-webhook.mjs # [Ops] Cek /health, set Telegram Webhook & menu perintah /
    ├── src/
    │   ├── index.ts             # [Prod] Router HTTP Worker (/health, /telegram/webhook, /oauth/*, /media/*, /internal/*)
    │   ├── handler.ts           # [Prod] Flow Start, /connect, /accounts, /status WITA, tombol Publish & rekap link
    │   ├── oauth.ts             # [Prod] OAuth 2.0 Meta (FB Page + IG) & Threads + auto-refresh token
    │   ├── crypto.ts            # [Prod] Enkripsi AES-256-GCM token D1 & HMAC-signed R2 media URL
    │   ├── media.ts             # [Prod] Staging R2 (/internal/media/*) & streaming Range (/media/*)
    │   ├── renderer.ts          # [Prod] HTTP client Worker -> Render (/health, /render, /publish, /audio)
    │   ├── db.ts                # [Prod] Query D1, klaim atomik, auto-expire job > 15 menit
    │   ├── telegram.ts          # [Prod] Klien Telegram Bot API & inline keyboard markup
    │   ├── auth.ts              # [Prod] Constant-time secret check (SHA-256) & whitelist user
    │   ├── parser.ts            # [Prod] Validasi URL Drive, hashtag, escapeHtml & formatting
    │   └── types.ts             # [Prod] Definisi tipe TypeScript Worker, D1 & Telegram
    └── test/
        └── worker.test.ts       # [Dev] Unit & integration test Worker (Vitest)
```

---

## Alur & Menu Bot Telegram (Cloud)

1. Tekan tombol **`🚀 Start`** untuk membangunkan mesin render dari mode idle.
2. Saat muncul **`✅ Mesin render sudah bangun & siap!`**, kirim **link folder Google Drive** (pastikan akses *Anyone with the link*).
3. Kirim **hashtag** → bot mengirim foto satu per satu, lalu merender & mengirim video 9:16 secara bertahap, diikuti pesan hashtag *tap-to-copy* dan ringkasan waktu selesai (**WITA**).

| Perintah | Fungsi |
| :--- | :--- |
| `/start` | Tampilkan layar awal & tombol **`🚀 Start`** |
| `/connect` | Hubungkan akun **Facebook Page + Instagram**, **Threads**, dan **TikTok** via OAuth 2.0 (auto-wake proxy callback Render `*.onrender.com` agar 1 klik di browser bebas blokir ISP, plus cadangan *paste* URL callback di chat) |
| `/accounts` | Cek status koneksi akun Meta & TikTok, masa berlaku token, refresh Threads/TikTok, atau putus akun |
| `/status` | Cek status mesin render, job terakhir (timestamp **WITA**), serta tombol **`🧹 Reset Job Macet`** jika ada job tersangkut |
| `/audio` | Lihat daftar file `.mp3` yang tersedia di mesin render |
| `/id` | Cek Telegram User ID Anda (untuk diisi ke `ALLOWED_USER_IDS`) |
| `/batal` | Batalkan sesi wizard yang sedang berjalan |
| `/help` | Tampilkan panduan singkat |

---

## Environment Variables & Secrets

### Render Web Service (`render.yaml` & Dashboard Render)
| Variable | Default / Keterangan |
| :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | **(Wajib, Secret)** Token bot production dari `@BotFather` |
| `WORKER_BASE_URL` | **(Wajib)** URL Cloudflare Worker production |
| `WORKER_CALLBACK_SECRET` | **(Wajib, Secret)** Secret acak yang sama dengan secret di Cloudflare Worker |
| `TZ` | `Asia/Makassar` (zona waktu container) |
| `APP_TZ_OFFSET_HOURS` | `8` (offset jam dari UTC) |
| `APP_TZ_LABEL` | `WITA` (label zona waktu pada output Telegram) |
| `VIDEO_WIDTH` / `VIDEO_HEIGHT` / `VIDEO_FPS` | Default Docker/Render: `720` / `1280` / `24` (HD 9:16 cepat & hemat 512 MB RAM; bisa dinaikkan ke `1080`/`1920`/`30`) |
| `FFMPEG_PRESET` / `FFMPEG_CRF` / `FFMPEG_THREADS` / `ZOOM_SUPERSAMPLE` | Default Docker: `ultrafast` / `25` / `1` / `1.0` |
| `MAX_VIDEOS` | `2` (set `1` bila ingin 1 video dipakai bersama IG & Threads untuk 2× lebih cepat) |

### Cloudflare Worker (`worker/cloudflare.config.ts`)
Secrets yang wajib diset di Cloudflare Worker:
- `RENDER_SERVICE_URL` — URL service Render (contoh: `https://<service>.onrender.com`)
- `TELEGRAM_BOT_TOKEN` — Token bot Telegram production
- `TELEGRAM_WEBHOOK_SECRET` — Secret token verifikasi header webhook Telegram
- `WORKER_CALLBACK_SECRET` — Secret komunikasi internal Worker ↔ Render
- `ALLOWED_USER_IDS` — *(Opsional, disarankan)* Daftar Telegram User ID dipisah koma
- `TOKEN_ENCRYPTION_KEY` — Kunci acak (min. 32 karakter) untuk enkripsi AES-256-GCM token medsos di D1
- `META_APP_ID` & `META_APP_SECRET` — Kredensial Meta App untuk OAuth Facebook Page + Instagram
- `THREADS_APP_ID` & `THREADS_APP_SECRET` — Kredensial Use Case Threads API untuk OAuth Threads
- R2 Binding `MEDIA_BUCKET` — Bucket `posting-misi-media` (dengan Lifecycle Rule hapus otomatis 1 hari)

---

## Panduan Development vs Production

### Apakah perlu Bot Telegram terpisah untuk Dev dan Prod?
- **Ya, sangat disarankan punya 2 bot (`Prod` dan `Dev`)** jika Anda ingin menguji chat Telegram secara langsung saat development.
- **Alasannya:** Telegram Bot API hanya mengizinkan **1 penerima update aktif per token**. Jika token bot production dipakai untuk `python main.py bot` (polling) atau webhook dev, webhook production akan bentrok/terputus.
- Jika saat dev Anda **hanya** menjalankan `python main.py cli` dan `npm test`, 1 bot saja sudah cukup.

### Alur Development (Lokal — Windows PowerShell)

```powershell
# 1. Install dependensi Python & pastikan FFmpeg terpasang
#    (pakai requirements-local.txt jika ingin menjalankan mode bot lokal)
pip install -r requirements-local.txt
winget install Gyan.FFmpeg

# 2. Siapkan .env lokal (gunakan token BOT DEV, bukan token production)
Copy-Item .env.example .env
python main.py check

# 3. Tes pipeline render tanpa menyentuh Telegram (paling aman & cepat)
python main.py cli --url "<link-folder-drive>" --hashtag "#Tag1 #Tag2"

# 4. Tes bot Telegram lokal (pastikan .env memakai token BOT DEV)
python main.py bot

# 5. Verifikasi & test Cloudflare Worker
Set-Location worker
npm run typecheck
npm test
npm run build
```

### Alur Deploy ke Production

1. **Deploy Render (Python Renderer):**
   - Commit dan `git push` ke branch utama. Render (`autoDeploy: true`) akan otomatis membangun ulang image Docker dan memicu `/internal/renderer-ready` saat selesai *boot*.
   - Pastikan `GET https://<url-render-anda>/health` mengembalikan `{"ok": true, ...}`.

2. **Deploy Cloudflare Worker & D1:**
   ```powershell
   Set-Location worker

   # Terapkan migrasi D1 jika ada file SQL baru
   npx cf d1 migrations apply posting-misi-db --remote

   # Deploy Worker ke Cloudflare
   npm run deploy

   # Jalankan dari folder worker/ agar .dev.vars terbaca (atau set env WORKER_BASE_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET)
   node scripts/register-webhook.mjs
   ```
