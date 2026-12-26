# Panduan Referensi UI/UX, Status Real-Time & Optimasi Performa — Bot Posting Misi

> **Referensi resmi:** [Telegram Bot API (`https://core.telegram.org/bots/api`)](https://core.telegram.org/bots/api)  
> **Tujuan dokumen ini:** Menjadi catatan/pengingat terpadu untuk:
> 1. Memilih fitur tampilan **Telegram Bot API** yang paling cocok dengan alur kerja bot **Posting Misi**.
> 2. Mencatat akar penyebab **kenapa proses render & publish terasa lama** berdasarkan audit kode aktual di repo ini.
> 3. Merancang **tampilan status yang jelas, hidup (real-time), dan tidak bikin bingung** dari awal sampai selesai publish ke Meta.

---

## 1. Alur Bot Saat Ini (Ringkasan Flow)

```text
/start ─▶ Klik [🚀 Start] ─▶ Bangunkan Render (Cold Start)
       ─▶ Kirim Link Folder Google Drive ─▶ Kirim Hashtag
       ─▶ Render Engine:
            1) List & download maks. 2 foto acak dari Drive
            2) Kirim foto ke Telegram + upload staging ke R2
            3) Render Video 1 (Ken Burns 9:16) ─▶ Kirim TG + stage R2
            4) Render Video 2 (Ken Burns 9:16) ─▶ Kirim TG + stage R2
            5) Kirim Hashtag + Ringkasan + Tombol Publish Meta
       ─▶ Klik [📤 Publish Semua] atau per platform (FB / IG / Threads)
       ─▶ Terima Rekap Link Postingan (IG / TikTok / Threads / FB)
```

---

## 2. Fitur Telegram Bot API yang Cocok untuk Flow Ini

Tidak semua fitur Telegram Bot API perlu dipakai. Berikut fitur resmi dari `core.telegram.org/bots/api` yang **paling relevan dan berdampak besar** untuk bot Posting Misi:

| Fitur Telegram Bot API | Kegunaan di Flow Posting Misi | Dampak UX |
| :--- | :--- | :--- |
| **`InlineKeyboardButton.style`** (`primary`, `success`, `danger`) | Mewarnai tombol sesuai fungsi: **`🚀 Start`** / **`📤 Publish Semua`** (`primary` biru atau `success` hijau), **`❌ Batal`** / **`🧹 Reset Job Macet`** / **`🔌 Putus`** (`danger` merah). | Hierarki aksi langsung terbaca tanpa baca teks panjang. |
| **`InlineKeyboardButton.copy_text`** (`CopyTextButton`) | Tombol 1-klik **`📋 Salin Hashtag`** dan **`📋 Salin Rekap Link`** langsung masuk clipboard HP/Desktop. | Tidak perlu repot tahan/blok teks atau pesan terpisah khusus `<code>`. |
| **HTML `<blockquote expandable>`** | Membungkus detail sekunder (daftar ukuran file, daftar audio, detail teknis error Meta/FFmpeg) agar terlipat rapi secara default. | Chat tetap bersih, tapi detail teknis tetap ada saat dibutuhkan. |
| **`setMessageReaction`** | Reaksi instan pada pesan user saat diterima: `👀` saat link Drive diterima, `⚡` saat job mulai jalan, `🎉` / `👍` saat selesai. | Feedback instan dalam <1 detik tanpa menambah spam bubble chat. |
| **`sendChatAction`** (`typing`, `upload_photo`, `upload_video`) | Menampilkan indikator aktivitas di bagian atas chat (*"sedang mengunggah video..."*). **Wajib diulang tiap ~4 detik** karena otomatis hilang setelah 5 detik. | User langsung tahu bot masih bekerja (bukan hang). |
| **`editMessageText` + `editMessageReplyMarkup`** | Satu **Live Status Card** yang diperbarui bertahap (checklist langkah + progress bar + durasi berjalan) dan tombol publish yang berubah label statusnya (`⏳` → `✅`). | Status jelas di 1 tempat, bebas spam pesan baru, mencegah double-click. |
| **`answerCallbackQuery`** (`show_alert`) | Toast singkat (`show_alert: false`) untuk konfirmasi klik biasa; popup dialog (`show_alert: true`) untuk peringatan penting (job aktif, token expired, media R2 sudah kedaluwarsa). | Peringatan penting tidak terlewat. |
| **`LinkPreviewOptions`** | Pengganti `disable_web_page_preview` (yang sudah deprecated sejak Bot API 7.0+). Pakai `link_preview_options: { is_disabled: true }` untuk pesan rekap link. | Kompatibel penuh dengan Bot API terbaru & tetap rapi tanpa preview menumpuk. |
| **`sendMediaGroup`** *(Opsional)* | Mengirim 2 foto hasil sekaligus dalam 1 album (1 bubble) alih-alih 2 pesan foto terpisah. | Chat lebih ringkas (tetap bisa disimpan terpisah per foto jika user lebih suka). |
| **`sendMessageDraft`** *(Bot API 9.3+)* | Streaming teks parsial di private chat (cocok untuk output teks bertahap / animasi status sementara sebelum pesan final dikirim). | Lihat catatan di bawah: untuk progress bar + tombol interaktif, **`editMessageText` lebih cocok** daripada `sendMessageDraft`. |

### Catatan Penting: `sendMessageDraft` vs `editMessageText`
- **`sendMessageDraft`** (Bot API 9.3+) dirancang untuk streaming teks sementara (seperti respons AI yang diketik kata demi kata) di private chat, tidak mengembalikan `message_id`, dan tidak mendukung tombol inline permanen. Jika `text: ""` dikirim, Telegram menampilkan animasi *"Thinking..."*.
- Untuk bot **Posting Misi** yang statusnya berupa **checklist tahap + progress persen FFmpeg + tombol aksi (Batal / Cek Status / Publish)**, pola terbaik adalah:
  - **Live Status Card via `editMessageText`** (dikombinasikan dengan **`sendChatAction` heartbeat tiap 4 detik**).
  - Opsional: pakai `sendMessageDraft` (dengan `text: ""` atau pesan singkat) **hanya** saat jeda tunggu *cold start* awal jika ingin efek *"Thinking..."*, lalu ganti dengan pesan permanen saat siap.

### Contoh Payload Resmi Siap Pakai

#### A. Tombol Berwarna (`style`) + Salin Clipboard (`copy_text`)
```json
{
  "inline_keyboard": [
    [
      {
        "text": "📋 Salin Hashtag",
        "copy_text": { "text": "#JagaIndonesia #KawalDataKopdes" }
      }
    ],
    [
      {
        "text": "📤 Publish Semua (FB + IG + Threads)",
        "callback_data": "pub:<jobId>:all",
        "style": "primary"
      }
    ],
    [
      { "text": "📘 FB Page", "callback_data": "pub:<jobId>:facebook_page" },
      { "text": "📸 Instagram", "callback_data": "pub:<jobId>:instagram" },
      { "text": "🧵 Threads", "callback_data": "pub:<jobId>:threads" }
    ],
    [
      { "text": "🚀 Start Lagi", "callback_data": "start_render_flow", "style": "success" }
    ]
  ]
}
```
> **Catatan tombol destruktif:** Untuk tombol **`❌ Batal`**, **`🧹 Reset Job Macet`**, dan **`🔌 Putus FB/IG/Threads`**, tambahkan `"style": "danger"` agar berwarna merah.

#### B. HTML `<blockquote expandable>` untuk Detail File / Log Error
```html
✅ <b>Render Selesai!</b> (01 menit 18 detik · 10:24:04 WITA)

<blockquote expandable><b>Detail File Terkirim (4 file):</b>
• DSCF9085.jpg (2.41 MB)
• DSCF9109.jpg (2.18 MB)
• video_1.mp4 (4.85 MB)
• video_2.mp4 (4.92 MB)</blockquote>

<i>Cek preview di atas, lalu pilih platform publish di bawah.</i>
```

#### C. Reaksi Cepat Pesan User (`setMessageReaction`)
```json
{
  "chat_id": 123456789,
  "message_id": 456,
  "reaction": [{ "type": "emoji", "emoji": "⚡" }]
}
```

#### D. `link_preview_options` (Pengganti `disable_web_page_preview`)
```json
{
  "chat_id": 123456789,
  "text": "Instagram : https://...\nTiktok : \nThreads : https://...\nFacebook : https://...",
  "link_preview_options": { "is_disabled": true }
}
```

---

## 3. Audit: Kenapa Prosesnya Lama?

Berdasarkan inspeksi langsung pada kode di repo ini, keterlambatan bukan berasal dari 1 titik saja, melainkan **akumulasi dari 6 bottleneck nyata**:

### Ringkasan Estimasi Waktu per Tahap (Kondisi Sekarang)

| # | Tahap | Lokasi Kode | Estimasi Durasi | Kenapa Lambat & Terasa "Diam"? |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Cold Start Render Free** | `render.yaml` (`plan: free`), `worker/src/renderer.ts` (`pingRenderHealth`) | **30–60 detik** | Container Render Free tidur setelah 15 menit idle. User **dipaksa menunggu bangun dulu** sebelum boleh kirim link Drive & hashtag. |
| 2 | **List & Download Google Drive** | `src/drive.py` (`download_and_select_photos`) | **10–30 detik** | `gdown` scraping HTML folder Drive + download 2 foto dilakukan **sekuensial** (satu per satu) + `shutil.copy2` ulang. |
| 3 | **Render 2 Video FFmpeg (`zoompan`)** | `src/video.py` (`render_ken_burns_video`), `src/job_runner.py`, `render.yaml` | **60–180 detik** *(terbesar!)* | Render Free hanya punya **~0.1 shared vCPU** + `FFMPEG_THREADS=1`. Filter `zoompan` menghitung interpolasi per-frame untuk **24 fps × 15 dtk = 360 frame × 2 video (720 frame)** secara berurutan, **tanpa update progress sama sekali** selama `subprocess.run()`. |
| 4 | **Upload Foto & Video ke TG + R2** | `src/job_runner.py` (L429–L497) | **15–45 detik** | Berjalan sekuensial per file. Jika foto DSLR > 9.5 MB jatuh ke `sendDocument` file mentah penuh. Retry memakai `time.sleep(2 * attempt)`. |
| 5 | **Publish Semua ke Meta (FB + IG + Threads)** | `worker/src/handler.ts` (L902), `src/render_server.py`, `src/publishers/*` | **60–150 detik** | **3 penyebab sekaligus:** (a) Worker `await triggerPublishJob` berurutan di loop `for`; (b) Render memakai **1 single worker thread** bersama FFmpeg sehingga FB → IG → Threads jalan **antre satu per satu**, padahal publish itu 100% I/O-bound; (c) IG Reels & Threads polling container tiap **5 detik** (masing-masing butuh 20–60 detik di server Meta). |
| 6 | **Status "Hilang" / Tidak Update** | `src/job_runner.py`, `src/publishers/runner.py`, `worker/src/handler.ts` | *(Persepsi)* | (a) `sendChatAction` hanya dipanggil 1× (hilang setelah 5 detik); (b) pesan `status_message_id` dikirim di awal sehingga **terdorong jauh ke atas** oleh 2 foto + 2 video; (c) selama proses publish Meta, **tidak ada edit status sama sekali**. |

---

### Detail Solusi Percepatan (Disusun dari Dampak Terbesar)

#### 1. Hilangkan Waktu Tunggu Cold Start dengan *Pre-Warm* + Input Paralel
- **Saat ini:** `/start` → tunggu user klik `🚀 Start` → tunggu Render bangun 30–50 detik → baru boleh kirim link Drive → baru ketik hashtag.
- **Perbaikan:**
  - Begitu user menjalankan `/start` (atau membuka flow), kirim fire-and-forget `pingRenderHealth` lewat `ctx.waitUntil(...)` agar Render mulai bangun **sejak detik pertama**.
  - Lebih baik lagi: izinkan user langsung kirim **Link Drive** dan **Hashtag** meski Render masih booting (`WAKING_RENDER`), lalu tampilkan status *"⏳ Menunggu mesin render selesai booting (estimasi 20–40 dtk)..."*. Waktu 15–30 detik yang dipakai user untuk copy-paste link akan **menutup sebagian besar waktu cold start**.

#### 2. Pisahkan Thread Pool Publish dari Antrean FFmpeg (Hemat 50–65% Waktu Publish!)
- **Saat ini:** `RenderJobManager` di `src/render_server.py` memaksa `render` dan `publish` antre di **1 thread yang sama**, sehingga saat klik **Publish Semua**, Threads baru mulai setelah FB selesai DAN IG selesai polling 40 detik.
- **Perbaikan:**
  - Pertahankan **1 worker khusus FFmpeg** (karena CPU & batas 512 MB RAM).
  - Buat **pool terpisah untuk Publish** (misal `ThreadPoolExecutor(max_workers=3)`) karena publish Meta hanya HTTP request + polling ringan (~2 MB RAM).
  - Di `worker/src/handler.ts` (`handlePublishCallback`), kirim `triggerPublishJob` untuk ketiga platform secara paralel dengan `Promise.all(...)` bukan `for ... await`.
  - **Hasil:** FB Page (~10 dtk), IG Reels (~35 dtk), dan Threads (~35 dtk) berjalan **bersamaan**. Total waktu turun dari ~90–140 detik menjadi **~35–45 detik saja**.

#### 3. Percepat FFmpeg & Tambah Progress Real-Time (`-progress pipe:1`)
- **Kenapa `zoompan` berat:** `zoompan` menjalankan ekspresi matematika + rescaling di CPU untuk setiap frame.
- **Opsi percepatan (pilih sesuai kebutuhan kualitas):**
  1. **`MAX_VIDEOS=1`** *(paling cepat — langsung hemat 50% waktu render!)*: Jika 1 video sudah cukup dipakai bersama untuk Instagram Reels & Threads (`meta_threads.py` memang sudah punya fallback ke `video_1.mp4`), waktu render langsung terpotong setengah.
  2. **Turunkan FPS atau durasi sedikit** di `render.yaml`: misal `VIDEO_FPS=20` (atau `VIDEO_DURATION=12`), frame turun dari 360 → 240 frame (**33% lebih cepat**) dan masih mulus untuk efek slow zoom-in.
  3. **Tambahkan `-tune stillimage`** pada argumen FFmpeg di `src/video.py` (lebih cocok & efisien untuk sumber foto diam/Ken Burns).
  4. **Baca progress FFmpeg real-time:** Ganti `subprocess.run()` menjadi `subprocess.Popen()` dengan `-progress pipe:1 -nostats`, baca `out_time_us=...` untuk menghitung persen (`0%` → `100%`) dan update status card tiap **3–4 detik**.

#### 4. Percepat Download Drive & Upload Foto
- Di `src/drive.py`: download 2 foto terpilih secara **paralel** (`ThreadPoolExecutor(max_workers=2)`) langsung ke `output_dir` (hapus `shutil.copy2` yang dobel I/O disk).
- Di `src/job_runner.py`: untuk foto DSLR yang besar (> 4–5 MB), buat versi kompresi ringan (misal max sisi 2048px, JPEG quality 88) khusus untuk kirim preview Telegram agar upload 3–5× lebih cepat (dan tidak jatuh ke `sendDocument`), sementara kualitas tetap tajam untuk HP & medsos.

---

## 4. Desain Status yang Jelas (Mockup Tampilan Baru)

Prinsip utama agar status terasa **jelas, jujur, dan tidak pernah terlihat macet**:
1. **Satu Live Status Card dengan Checklist Fase + Timer:** User selalu melihat posisi sekarang di tahap ke berapa, apa yang sudah selesai, apa yang sedang jalan, dan berapa lama sudah berjalan.
2. **Jangan Biarkan Status Card Tenggelam:**
   - Masalah saat ini: `status_message_id` dikirim paling awal, lalu tertutup 2 foto + 2 video.
   - **Solusi:** Setiap selesai mengirim media (foto/video), **hapus pesan status lama (`deleteMessage`) lalu kirim ulang status card terbaru di posisi paling bawah chat** (atau kirim 1 status card baru di bawah media). Dengan begitu, status progres **selalu berada tepat di bagian paling bawah layar** tanpa perlu scroll!
3. **Heartbeat `sendChatAction` tiap 4 detik:** Jalankan background thread kecil selama render/upload agar indikator Telegram (*"sedang mengetik..."* / *"sedang mengunggah video..."*) tidak pernah mati sebelum proses selesai.
4. **Update Status Publish Per Platform di 1 Kartu yang Sama:** Saat FB selesai duluan, kartu langsung berubah menampilkan centang hijau untuk FB sambil IG & Threads masih menunjukkan spinner.

---

### Mockup A — Layar Awal (`/start`) & Pre-Warm

```html
👋 <b>Generator Konten Harian</b>

Siapkan <b>link folder Google Drive</b> &amp; <b>hashtag</b> Anda.
<i>ℹ️ Mesin render sedang dicek di latar belakang...</i>
```
Tombol:
- `[ 🚀 Mulai Buat Konten ]` (`style: "primary"`)
- `[ 📊 Status ]` `[ 🔗 Akun Meta ]`

---

### Mockup B — Live Status Card Saat Render Berjalan (Selalu di Bawah Chat)

**Saat sedang download foto:**
```html
⚙️ <b>Memproses Konten...</b>  <code>(00:12)</code>

⏳ <b>1. Google Drive</b> — Mengunduh 2 foto acak...
○  <b>2. Kirim Foto &amp; Staging</b> — Menunggu
○  <b>3. Render Video 1/2</b> — Menunggu
○  <b>4. Render Video 2/2</b> — Menunggu
○  <b>5. Finalisasi</b> — Menunggu
```
*(Chat action: `typing` diulang tiap 4 detik)*

**Saat sedang render Video 1 (dengan progress real-time dari FFmpeg `-progress pipe:1`):**
```html
⚙️ <b>Memproses Konten...</b>  <code>(00:46)</code>

✅ <b>1. Google Drive</b> — 2 foto dipilih (8.2 dtk)
✅ <b>2. Kirim Foto &amp; Staging</b> — 2/2 foto terkirim
⏳ <b>3. Render Video 1/2</b> — <code>▓▓▓▓▓▓░░░░</code> <b>62%</b> (720×1280 · 24fps)
○  <b>4. Render Video 2/2</b> — Menunggu
○  <b>5. Finalisasi</b> — Menunggu
```
*(Setelah 2 foto terkirim, pesan status lama dihapus & dikirim ulang di bawah foto agar tetap terlihat di bagian bawah layar!)*

---

### Mockup C — Hasil Selesai + Panel Aksi Modern

```html
✅ <b>Konten Siap Diposting!</b>
⏱️ Total waktu: <b>1 menit 24 detik</b> (selesai 10:24:04 WITA)

<b>Hashtag:</b>
<code>#JagaIndonesia #KawalDataKopdes</code>

<blockquote expandable><b>Rincian File (4 file):</b>
• DSCF9085.jpg — 2.41 MB
• DSCF9109.jpg — 2.18 MB
• video_1.mp4 — 4.85 MB (audio: epic_army.mp3)
• video_2.mp4 — 4.92 MB (audio: heroic_bg.mp3)</blockquote>

<i>Cek preview media di atas, lalu tekan tombol Publish di bawah.</i>
```
Tombol:
- `[ 📋 Salin Hashtag ]` (`copy_text`)
- `[ 📤 Publish Semua (FB + IG + Threads) ]` (`style: "primary"`)
- `[ 📘 FB Page ]` `[ 📸 Instagram ]` `[ 🧵 Threads ]`
- `[ 🚀 Buat Konten Lagi ]` (`style: "success"`)

---

### Mockup D — Live Status Card Saat Publish ke Meta (Paralel & Jelas)

**Saat sedang berlangsung (di-edit tiap ada perubahan status platform):**
```html
📤 <b>Status Publish ke Media Sosial</b>  <code>(00:28)</code>

✅ <b>Facebook Page</b> — Terbit! (<a href="https://facebook.com/...">Buka Post</a>)
⏳ <b>Instagram Reels</b> — Menunggu Meta memproses video... (poll #4)
⏳ <b>Threads Video</b> — Menunggu Threads memproses video... (poll #3)
```

**Saat semua selesai (kartu status di-update + rekap link siap salin):**
```html
🎉 <b>Publish Selesai!</b>  <code>(00:42 · 10:25:10 WITA)</code>

✅ <b>Facebook Page</b> — <a href="https://facebook.com/...">Terbit</a>
✅ <b>Instagram Reels</b> — <a href="https://instagram.com/...">Terbit</a>
✅ <b>Threads Video</b> — <a href="https://threads.net/...">Terbit</a>

<b>Rekap Link:</b>
<code>Instagram : https://instagram.com/...
Tiktok : 
Threads : https://threads.net/...
Facebook : https://facebook.com/...</code>
```
Tombol:
- `[ 📋 Salin Rekap Link ]` (`copy_text` berisi format 4 baris lengkap siap tempel ke laporan!)
- `[ 🚀 Buat Konten Lagi ]` (`style: "success"`)

> Jika salah satu platform gagal (misal Threads gagal sementara FB & IG sukses), kartu langsung menampilkan:
> `❌ Threads Video — Gagal (token kedaluwarsa)` + tombol **`[ 🔁 Coba Ulang Threads ]`** (`style: "primary"`) dan **`[ 🔗 /connect ]`**.

---

### Mockup E — Error State yang Rapi

```html
❌ <b>Gagal Memproses Konten</b>
Tahap gagal: <b>Google Drive (Langkah 1/5)</b>

Penyebab: Folder tidak dapat diakses publik. Pastikan izin folder diset ke <b>Anyone with the link</b>.

<blockquote expandable><b>Detail Teknis:</b>
gdown.download_folder returned None for folder_id=xxx</blockquote>
```
Tombol:
- `[ 🔁 Coba Lagi ]` (`style: "primary"`)
- `[ 📊 Cek Status ]`

---

## 5. Aturan Wajib Telegram Bot API (Agar Tidak Kena Rate Limit / Error)

Saat mengimplementasikan live status & fitur UI di atas, patuhi aturan berikut dari `core.telegram.org/bots/api`:

1. **Throttle `editMessageText` minimal 2–3 detik per update**
   - Telegram membatasi edit pesan pada chat yang sama (~20 pesan/menit di grup, ~1 pesan/detik di private chat, namun edit terlalu rapat memicu `429 Too Many Requests` dengan `retry_after`).
   - Untuk progress FFmpeg, update cukup setiap **3–4 detik** atau setiap lonjakan **≥15%** (misal `0% → 20% → 40% → 60% → 80% → 100%`).
2. **Cegah Error `400 Bad Request: message is not modified`**
   - Selalu simpan `last_status_text` di memori; jangan panggil `editMessageText` jika teks baru sama persis dengan teks sebelumnya.
3. **Heartbeat `sendChatAction` setiap 4–4.5 detik**
   - Indikator chat action otomatis hilang setelah **5 detik** atau begitu bot mengirim pesan. Jangan panggil lebih cepat dari 4 detik.
4. **Batas `callback_data` maksimal 64 byte**
   - UUID (36 karakter) + prefix `pub:` + `:facebook_page` = 54 byte (masih aman, tetapi jangan ditambah data panjang lagi).
5. **Batas `CopyTextButton.text`**
   - Maksimal **256 karakter** per tombol `copy_text`. Untuk hashtag atau rekap 3 link biasanya aman (~120–220 karakter); jika rekap link melebihi 256 karakter, fallback ke blok `<code>...</code>` (tap-to-copy) dan jangan kirim field `copy_text` agar tidak ditolak API.
6. **Selalu Escape HTML**
   - Semua teks dinamis (nama file, pesan error, nama akun Meta, hashtag) wajib lewat `escapeHtml()` (Worker) / `html.escape()` (Python) sebelum dibungkus tag `<b>`, `<code>`, atau `<blockquote expandable>`.
7. **Gunakan `link_preview_options`**
   - Ganti `disable_web_page_preview: true` di `worker/src/telegram.ts` menjadi `link_preview_options: { is_disabled: true }`.

---

## 6. Checklist Pengingat Implementasi (Roadmap Bertahap)

### Fase 1 — Perbaikan Status & Tampilan (Quick Win, Dampak Paling Terasa) ✅ Selesai
- [x] **`worker/src/telegram.ts` & `worker/src/types.ts`:**
  - Tambah dukungan `style?: "primary" | "success" | "danger"` dan `copy_text?: { text: string }` di tipe `InlineKeyboardButton`.
  - Ganti `disable_web_page_preview` ke `link_preview_options: { is_disabled: true }`.
  - Tambah helper `setMessageReaction()`, `sendChatAction()`, `deleteTelegramMessage()`, dan `answerCallbackQuery(..., showAlert)`.
- [x] **`src/job_runner.py`:**
  - Ubah status teks polos menjadi **Live Status Card checklist** (`✅ / ⏳ / ○`) + timer berjalan.
  - Tambah background thread **heartbeat `sendChatAction` tiap 4 detik** selama render & upload.
  - Hapus & kirim ulang status card setelah mengirim media agar status selalu berada di bagian bawah chat.
  - Gunakan `<blockquote expandable>` untuk daftar file & detail teknis error.
  - Tambahkan tombol `📋 Salin Hashtag` (`copy_text`) & warna `style` pada tombol Publish/Start.
- [x] **`worker/src/handler.ts` & `worker/src/index.ts`:**
  - Simpan `publish_status_message_id` (di D1 / tabel `jobs`) supaya 1 pesan status publish bisa di-edit live tiap kali FB, IG, atau Threads berubah status (`⏳` → `✅` / `❌`).
  - Tambah tombol `📋 Salin Rekap Link` (`copy_text`, dengan cek panjang ≤ 256 karakter).

### Fase 2 — Percepatan Proses Nyata (Kurangi Durasi Total 40–60%)
- [ ] **`worker/src/handler.ts`:**
  - *Pre-warm* Render lewat `ctx.waitUntil(pingRenderHealth(env))` saat `/start` dipanggil.
  - Di `handlePublishCallback`, ubah dispatch publish dari `for ... await` menjadi `Promise.all(...)`.
- [ ] **`src/render_server.py`:**
  - Pisahkan executor **Render FFmpeg** (1 worker ketat demi 512 MB RAM) dari executor **Publish Meta** (`ThreadPoolExecutor(max_workers=3)` agar FB, IG, Threads berjalan paralel).
- [ ] **`src/video.py`:**
  - Ganti `subprocess.run` ke `subprocess.Popen` dengan `-progress pipe:1 -nostats` agar bisa kirim callback persentase progres FFmpeg (`0%–100%`) ke Live Status Card.
  - Tambahkan `-tune stillimage` dan evaluasi `VIDEO_FPS=20` atau `MAX_VIDEOS=1` di `render.yaml` bila ingin render jauh lebih cepat di Render Free Tier.
- [ ] **`src/drive.py`:**
  - Download 2 foto terpilih secara paralel (`ThreadPoolExecutor(max_workers=2)`) langsung ke `output_dir` tanpa `shutil.copy2`.

### Fase 3 — Polish Opsional
- [ ] Tambah callback status granular dari `src/publishers/meta_instagram.py` & `meta_threads.py` saat polling (`poll #1`, `poll #2`, dst.) agar user tahu proses sedang menunggu transcoding di server Meta (bukan bot yang macet).
- [ ] Opsi toggle `sendMediaGroup` jika user lebih suka 2 foto dikirim dalam 1 album.
- [ ] Evaluasi `sendMessageDraft` (Bot API 9.3+) untuk indikator *"Thinking..."* ringan saat waiting cold start.

---

## 7. Catatan Pengingat Batasan Render Free / Hobby Plan ✅ Sudah Disesuaikan

| Batasan Resmi Render Free | Perlindungan yang Sudah Diterapkan |
| :--- | :--- |
| **Outbound Bandwidth (5 GB / bulan)** | **R2-First URL Delivery:** Render upload **1× saja** ke Cloudflare R2 (`/internal/media/*` mengembalikan `signed_url`), lalu Telegram mengambil media langsung dari R2 (*0 egress fee*, fallback otomatis ke upload lokal bila perlu). Ditambah optimasi foto maks. `2048px` (JPEG q=88) & FFmpeg `superfast`, `CRF=26`, `maxrate=1500k`, `-tune stillimage`, audio `96k` → outbound turun dari ~50 MB/job menjadi **~5 MB/job** (hemat ~89%). |
| **RAM 512 MB** | Antrean single-worker ketat, `720×1280` 24fps, `FFMPEG_THREADS=1`, single-stream R2 upload (tanpa double buffer upload paralel), `shutil.move` di `src/drive.py`, `gc.collect()`, `FFMPEG_TIMEOUT_SECONDS=300`, dan pemantauan `memory_rss_mb` di `GET /health`. |
| **Spin-down 15 Menit & `SIGTERM` (30 dtk)** | Saat `SIGTERM` diterima, `render_server.py` langsung menolak job baru (`503`), memicu `cancel_event` agar FFmpeg berhenti bersih, melapor callback ke Worker (job tidak nyangkut 15 menit di D1), dan menunggu hingga 20 detik sebelum exit. |
| **750 Free Instance Hours / Bulan** | Tanpa ping 24/7 (biarkan Render tidur otomatis saat idle >15 menit), pemakaian riil hanya ~10–40 jam/bulan. |
| **Ephemeral Filesystem** | Seluruh state disimpan di Cloudflare D1 dan media di Cloudflare R2; disk `/tmp` Render dibersihkan per file/job. |
