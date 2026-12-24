# Posting Misi — Generator Konten Harian

Otomasi pembuatan aset konten harian dari folder Google Drive menjadi:
- Maksimal **2 foto acak** (siap posting Facebook / Threads)
- **Video vertikal 9:16 (`1080×1920`, 15 detik)** dengan efek *slow zoom-in* (Ken Burns), *blurred background* tanpa distorsi (pre-composite via Pillow), dan musik `.mp3` acak + *fade out* 1 detik
- Teks hashtag *tap-to-copy* di Telegram (serta `aset/caption.txt` di mode lokal)

Dapat dijalankan 24/7 secara cloud (**Cloudflare Worker + D1 + Render Free Docker**) maupun lokal lewat **Telegram Bot** / **PowerShell CLI**.

---

## Arsitektur Cloud (Cloudflare Worker + D1 + Render)

1. **Cloudflare Worker + D1** (`worker/`):
   - Aktif 24/7 menerima webhook Telegram (`message` & `callback_query`).
   - Menyimpan sesi alur tombol Start (`user_sessions`) dan riwayat job (`jobs`) di **Cloudflare D1**.
   - **Flow tombol Start (wake-first)**: layar awal hanya menampilkan tombol **`🚀 Start`** (input teks/link bebas saat idle tidak diproses). Ketika tombol ditekan, Worker membangunkan Render dari mode idle terlebih dahulu; setelah Render siap, barulah bot meminta **link folder Google Drive** lalu **hashtag**.
2. **Render Free Web Service (Docker)** (`Dockerfile`, `render.yaml`, `src/render_server.py`):
   - Khusus mesin kerja berat (download Google Drive + Pillow + FFmpeg 9:16 + upload hasil ke Telegram).
   - Dioptimalkan untuk **512 MB RAM** (`VIDEO_WIDTH=1080`, `VIDEO_HEIGHT=1920`, `FFMPEG_PRESET=superfast`, `FFMPEG_THREADS=1`, `ZOOM_SUPERSAMPLE=1.0`, antrean 1 job sekaligus).
   - Saat selesai *cold start*, Render otomatis mengirim callback `POST /internal/renderer-ready` ke Cloudflare Worker sehingga user langsung menerima prompt Langkah 1/2 tanpa macet.

---

## Struktur Project

```text
Posting Misi/
├── Dockerfile                 # Image Docker Python 3.11 + FFmpeg untuk Render
├── render.yaml                # Blueprint Render Free Web Service
├── main.py                    # Entry point lokal (bot | cli | check)
├── requirements.txt           # Dependensi Python
├── audio/                     # Koleksi musik .mp3 untuk background video
├── aset/                      # Hasil generate mode lokal (diabaikan git)
├── src/
│   ├── config.py              # Path, konstanta video/FFmpeg (bisa dioverride via env)
│   ├── drive.py               # Validasi & download maks. 2 foto acak Google Drive
│   ├── video.py               # Pre-composite Pillow & render FFmpeg 9:16 hemat RAM
│   ├── pipeline.py            # Orkestrasi pipeline & runner CLI
│   ├── job_runner.py          # Eksekusi job cloud, upload Telegram & callback status
│   ├── render_server.py       # HTTP server Render (/health, /audio, /render) + antrean
│   ├── telegram_bot.py        # Telegram Bot lokal (polling)
│   └── publishers/            # Ruang siap ekspansi auto-post medsos
└── worker/
    ├── cloudflare.config.ts   # Konfigurasi Cloudflare Worker + D1 + secrets
    ├── migrations/
    │   ├── 0001_init.sql      # Skema awal user_sessions & jobs
    │   └── 0002_wake_flow.sql # Tambah kolom wake_message_id untuk flow wake-first
    ├── scripts/
    │   └── register-webhook.mjs # Registrasi webhook Telegram (message + callback_query)
    ├── src/
    │   ├── index.ts           # Router HTTP Worker (/health, /telegram/webhook, /internal/*)
    │   ├── handler.ts         # Handler tombol Start, wake Render, wizard 2 langkah & menu /
    │   ├── renderer.ts        # Klien HTTP Worker -> Render (/health, /render, /audio)
    │   ├── db.ts              # Query D1 & klaim atomik sesi/job
    │   ├── telegram.ts        # Klien Bot API + inline keyboard markup
    │   ├── auth.ts            # Constant-time secret check & whitelist user
    │   ├── parser.ts          # Validasi URL Google Drive, hashtag & formatting
    │   └── types.ts           # Definisi tipe WorkerEnv, D1, dan Telegram
    └── test/
        └── worker.test.ts     # Unit test Vitest
```

---

## Deploy Cloud (Render + Cloudflare Worker)

### 1. Deploy Mesin Render di Render.com
1. Push repository ke GitHub.
2. Di dashboard Render → **New + → Web Service** (atau **Blueprint** memakai `render.yaml`) → sambungkan repo Anda → pilih **Runtime: Docker**, plan **Free**.
3. Isi Environment Variables di Render:
   | Variable | Contoh / Keterangan |
   | :--- | :--- |
   | `TELEGRAM_BOT_TOKEN` | Token bot dari `@BotFather` |
   | `WORKER_BASE_URL` | URL Cloudflare Worker (contoh: `https://posting-misi-bot.<subdomain>.workers.dev`) |
   | `WORKER_CALLBACK_SECRET` | Secret acak yang sama persis dengan secret di Cloudflare Worker |
   | `VIDEO_WIDTH` / `VIDEO_HEIGHT` | Opsional (default `1080` / `1920`, bisa diturunkan ke `720` / `1280` bila ingin render lebih cepat) |
   | `FFMPEG_PRESET` / `FFMPEG_THREADS` / `ZOOM_SUPERSAMPLE` | Default Docker: `superfast` / `1` / `1.0` |
4. Pastikan `GET https://<url-render-anda>/health` mengembalikan `{"ok": true, ...}`.

### 2. Migrasi D1, Deploy Cloudflare Worker & Registrasi Webhook
```powershell
# 1. Jalankan migrasi D1 terbaru ke database remote
npx --prefix worker cf d1 migrations apply posting-misi-db --remote

# 2. Set secret RENDER_SERVICE_URL (URL service Render Anda) di Cloudflare Worker
#    lalu deploy ulang Worker:
npm --prefix worker run deploy

# 3. Registrasi ulang Telegram Webhook (wajib agar callback_query tombol Start aktif)
node worker/scripts/register-webhook.mjs
```

---

## Alur & Menu Bot Telegram

- **Layar Awal**: tekan tombol **`🚀 Start`** untuk membangunkan mesin render dari mode idle. Setelah muncul notifikasi **`✅ Mesin render sudah bangun & siap!`**, kirim **link folder Google Drive**, lalu kirim **hashtag**.
- **Menu `/` (pojok kiri bawah)**:
  | Perintah | Fungsi |
  | :--- | :--- |
  | `/start` | Tampilkan tombol **`🚀 Start`** |
  | `/status` | Cek status render & riwayat job terakhir |
  | `/audio` | Lihat daftar file `.mp3` yang tersedia di mesin render |
  | `/id` | Cek Telegram User ID Anda (untuk `ALLOWED_USER_IDS`) |
  | `/batal` | Batalkan sesi yang sedang berjalan |
  | `/help` | Tampilkan panduan singkat |

---

## Mode Lokal (Windows PowerShell)

```powershell
# 1. Install dependensi Python & pastikan FFmpeg terpasang
pip install -r requirements.txt
winget install Gyan.FFmpeg

# 2. Salin .env.example menjadi .env lalu isi TELEGRAM_BOT_TOKEN
Copy-Item .env.example .env

# 3. Cek kesiapan environment lokal
python main.py check

# 4. Jalankan via CLI atau Telegram Bot lokal
python main.py cli
python main.py cli --url "<link>" --hashtag "#Tag1 #Tag2"
python main.py bot
```
