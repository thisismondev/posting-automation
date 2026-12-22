# Posting Misi — Generator Konten Harian

Otomasi pembuatan aset konten harian dari folder Google Drive menjadi:
- Maksimal **2 foto acak** (siap posting Facebook / Threads)
- **Video vertikal 9:16 (`1080x1920`, 15 detik)** dengan efek *slow zoom-in* (Ken Burns), background blur tanpa distorsi, dan musik `.mp3` acak + *fade out* 1 detik
- File **`aset/caption.txt`** berisi hashtag

Dapat dijalankan langsung lewat **Telegram Bot** maupun **PowerShell CLI**.

## Struktur Project

```text
Posting Misi/
├── main.py                  # Entry point tunggal (bot | cli | check)
├── requirements.txt         # Dependensi Python
├── .env.example             # Template konfigurasi bot Telegram
├── .gitignore
├── audio/                   # Koleksi musik .mp3 untuk background video
├── aset/                    # Hasil generate terbaru (otomatis dibersihkan)
└── src/
    ├── config.py            # Path, konstanta video/audio, loader .env
    ├── drive.py             # Validasi & download foto acak Google Drive
    ├── video.py             # Normalisasi EXIF & render FFmpeg 9:16
    ├── pipeline.py          # Orkestrasi pipeline & runner CLI
    ├── telegram_bot.py      # Telegram Bot (Menu '/', wizard /buat, /status, /audio)
    └── publishers/          # Ruang siap ekspansi auto-post medsos (FB/IG/Threads/TikTok)
```

## Setup Awal (Windows PowerShell)

```powershell
# 1. Install dependensi Python
pip install -r requirements.txt

# 2. Pastikan FFmpeg terpasang
winget install Gyan.FFmpeg

# 3. Buat file .env dari template lalu isi TELEGRAM_BOT_TOKEN dari @BotFather
Copy-Item .env.example .env

# 4. Cek kesiapan environment
python main.py check
```

## Perintah Terminal

| Perintah | Fungsi |
| :--- | :--- |
| `python main.py bot` | Menjalankan Telegram Bot lokal |
| `python main.py cli` | Generate konten lewat terminal (interaktif) |
| `python main.py cli --url "<link>" --hashtag "#Tag1 #Tag2"` | Generate konten lewat terminal tanpa prompt (siap untuk otomatisasi) |
| `python main.py check` | Mengecek kesiapan Python, library, FFmpeg, audio, dan `.env` |

## Perintah Bot Telegram

Menu perintah `/` otomatis terdaftar saat bot dijalankan:

| Perintah | Fungsi |
| :--- | :--- |
| `/buat` | Mulai 2 langkah: bot minta link Google Drive dulu → lalu minta hashtag |
| *(kirim link Google Drive saja)* | Langsung kirim link tanpa `/buat` → bot otomatis balas meminta hashtag |
| `/buat <link> <hashtag>` *(atau 1 pesan)* | Mode cepat jika ingin mengirim link & hashtag sekaligus |
| `/status` | Cek status bot (idle/merender), jumlah audio, dan isi `aset/` terakhir |
| `/audio` | Lihat daftar file `.mp3` yang tersedia di folder `audio/` |
| `/id` | Cek Telegram User ID Anda (untuk diisi ke `ALLOWED_USER_IDS` di `.env`) |
| `/batal` | Batalkan proses input `/buat` interaktif |
| `/help` | Tampilkan panduan singkat semua perintah |
