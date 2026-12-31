import { escapeHtml } from "./parser.ts";

export const APP_NAME = "Posting Misi Automation";
export const CONTACT_EMAIL = "mondostudio.dev@gmail.com";
export const LAST_UPDATED = "31 Desember 2026 / December 31, 2026";

function normalizeOrigin(origin: string): string {
  return origin.replace(/\/+$/, "");
}

function renderLegalHtml(
  title: string,
  description: string,
  bodyHtml: string,
  origin: string,
  method = "GET",
  cacheControl = "public, max-age=3600",
): Response {
  const base = normalizeOrigin(origin);
  const html = `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — ${escapeHtml(APP_NAME)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <meta name="robots" content="index, follow" />
  <style>
    :root {
      color-scheme: light;
      --bg: #f8fafc;
      --card: #ffffff;
      --text: #0f172a;
      --muted: #475569;
      --border: #e2e8f0;
      --accent: #0f766e;
      --accent-soft: #f0fdfa;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.65;
    }
    .wrap {
      max-width: 820px;
      margin: 0 auto;
      padding: 32px 20px 56px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    .brand {
      font-size: 18px;
      font-weight: 700;
      color: var(--text);
      text-decoration: none;
    }
    nav {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      font-size: 14px;
    }
    nav a, footer a {
      color: var(--accent);
      text-decoration: none;
      font-weight: 500;
    }
    nav a:hover, footer a:hover {
      text-decoration: underline;
    }
    main {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px 28px 32px;
      box-shadow: 0 2px 12px rgba(15, 23, 42, 0.04);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 26px;
      line-height: 1.25;
    }
    h2 {
      margin: 26px 0 10px;
      font-size: 18px;
      line-height: 1.35;
      color: var(--text);
    }
    p {
      margin: 0 0 12px;
      color: var(--text);
    }
    ul, ol {
      margin: 0 0 14px;
      padding-left: 22px;
    }
    li {
      margin-bottom: 6px;
    }
    .meta {
      font-size: 13px;
      color: var(--muted);
      margin-bottom: 20px;
    }
    .notice {
      background: var(--accent-soft);
      border: 1px solid #99f6e4;
      border-radius: 10px;
      padding: 14px 16px;
      margin: 16px 0;
    }
    code {
      background: #f1f5f9;
      padding: 2px 6px;
      border-radius: 5px;
      font-size: 0.92em;
      word-break: break-word;
    }
    footer {
      margin-top: 24px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 12px;
      font-size: 13px;
      color: var(--muted);
    }
    .footer-links {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <a class="brand" href="${escapeHtml(base)}/">${escapeHtml(APP_NAME)}</a>
      <nav aria-label="Legal Navigation">
        <a href="${escapeHtml(base)}/">Home</a>
        <a href="${escapeHtml(base)}/privacy">Privacy Policy</a>
        <a href="${escapeHtml(base)}/terms">Terms of Service</a>
        <a href="${escapeHtml(base)}/data-deletion">Data Deletion</a>
      </nav>
    </header>
    <main>
      ${bodyHtml}
    </main>
    <footer>
      <div>&copy; 2026 ${escapeHtml(APP_NAME)} &middot; Contact: <a href="mailto:${escapeHtml(CONTACT_EMAIL)}">${escapeHtml(CONTACT_EMAIL)}</a></div>
      <div class="footer-links">
        <a href="${escapeHtml(base)}/privacy">Privacy Policy</a>
        <a href="${escapeHtml(base)}/terms">Terms of Service</a>
        <a href="${escapeHtml(base)}/data-deletion">Data Deletion</a>
      </div>
    </footer>
  </div>
</body>
</html>`;

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  });

  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(html, { status: 200, headers });
}

export function renderLandingPage(origin: string, method = "GET"): Response {
  const base = normalizeOrigin(origin);
  const body = `
    <h1>${escapeHtml(APP_NAME)}</h1>
    <p class="meta">Internal Social Media Content Preparation &amp; Publishing Automation</p>
    <p>
      <strong>${escapeHtml(APP_NAME)}</strong> adalah alat otomasi internal berbasis bot Telegram yang membantu
      operator resmi menyiapkan aset foto dan video pendek vertikal dari Google Drive, lalu menerbitkannya ke akun
      media sosial yang telah terhubung melalui API resmi (termasuk <strong>Facebook Page</strong>,
      <strong>Instagram</strong>, <strong>Threads</strong>, dan <strong>TikTok</strong>).
    </p>
    <p>
      <em>${escapeHtml(APP_NAME)} is an internal Telegram-based automation tool enabling authorized operators to prepare
      photo and short vertical video assets from Google Drive and publish them to their own connected social media
      accounts through official platform APIs (including Meta Facebook Page, Instagram, Threads, and TikTok).</em>
    </p>
    <h2>Dokumen Hukum &amp; Privasi / Legal &amp; Compliance</h2>
    <ul>
      <li><a href="${escapeHtml(base)}/privacy"><strong>Privacy Policy (Kebijakan Privasi)</strong></a> — Jenis data yang dikumpulkan, tujuan pemrosesan, keamanan, dan hak pengguna.</li>
      <li><a href="${escapeHtml(base)}/terms"><strong>Terms of Service (Ketentuan Layanan)</strong></a> — Ketentuan penggunaan layanan otomasi konten dan integrasi API pihak ketiga.</li>
      <li><a href="${escapeHtml(base)}/data-deletion"><strong>Data Deletion Instructions (Penghapusan Data)</strong></a> — Panduan mencabut akses akun dan menghapus seluruh token/data tersimpan.</li>
    </ul>
    <div class="notice">
      <strong>Kontak / Support:</strong> Untuk pertanyaan, dukungan teknis, atau permintaan penghapusan data,
      hubungi <a href="mailto:${escapeHtml(CONTACT_EMAIL)}">${escapeHtml(CONTACT_EMAIL)}</a>.
    </div>
  `;

  return renderLegalHtml(
    "Official Website",
    `${APP_NAME} — Internal content automation tool for Facebook, Instagram, Threads, and TikTok.`,
    body,
    origin,
    method,
  );
}

export function renderPrivacyPolicyPage(origin: string, method = "GET"): Response {
  const base = normalizeOrigin(origin);
  const body = `
    <h1>Privacy Policy / Kebijakan Privasi</h1>
    <p class="meta">Effective &amp; Last Updated: ${escapeHtml(LAST_UPDATED)} &middot; App: ${escapeHtml(APP_NAME)}</p>

    <p>
      Kebijakan Privasi ini menjelaskan bagaimana <strong>${escapeHtml(APP_NAME)}</strong> ("kami", "aplikasi")
      mengumpulkan, menggunakan, menyimpan, dan menghapus informasi saat operator resmi menghubungkan akun media
      sosial mereka melalui API resmi pihak ketiga (termasuk <strong>Meta Platforms — Facebook, Instagram, Threads</strong>,
      <strong>TikTok</strong>, serta layanan pendukung seperti Telegram dan Google Drive).
    </p>
    <p>
      <em>This Privacy Policy explains how <strong>${escapeHtml(APP_NAME)}</strong> collects, processes, stores, and
      deletes information when authorized users connect their social media accounts through official APIs (including
      Meta Facebook Page, Instagram, Threads, and TikTok).</em>
    </p>

    <h2>1. Information We Collect / Data yang Kami Kumpulkan</h2>
    <ul>
      <li><strong>Account &amp; Authentication Data:</strong> Platform user/account IDs, Page/profile display names, usernames, and OAuth access/refresh tokens granted explicitly by the user via official OAuth 2.0 flows (Facebook, Instagram, Threads, TikTok).</li>
      <li><strong>Telegram Operator Identifiers:</strong> Telegram User ID and Chat ID used strictly to enforce operator access control (whitelist) and deliver publishing status notifications.</li>
      <li><strong>Content Inputs:</strong> Public Google Drive folder URLs, selected images, rendered short videos, captions, and hashtags submitted explicitly by authorized operators for publishing.</li>
      <li><strong>Operational Logs:</strong> Basic server diagnostics (HTTP path, status codes, timestamps, and error summaries) for reliability and debugging. OAuth authorization codes and access tokens are redacted and never intentionally logged.</li>
    </ul>

    <h2>2. How We Use &amp; Process Data / Tujuan Penggunaan Data</h2>
    <ul>
      <li>Authenticate authorized operators and maintain valid connections to their own connected social media accounts.</li>
      <li>Download user-provided media from Google Drive, render vertical videos, and publish photos or videos to the user's selected platforms (Facebook Page, Instagram, Threads, TikTok) only after explicit operator action.</li>
      <li>Monitor publishing job status, report published links back to the operator, and troubleshoot API or rendering errors.</li>
      <li><strong>No Sale or Advertising Use:</strong> We do <strong>not</strong> sell, rent, trade, or share your personal data or platform API data with third parties for advertising, data brokering, or user profiling.</li>
    </ul>

    <h2>3. Data Storage, Security &amp; Retention / Penyimpanan &amp; Keamanan</h2>
    <ul>
      <li><strong>Encrypted Token Storage:</strong> OAuth access tokens and refresh tokens are encrypted at rest using <code>AES-256-GCM</code> before being stored in our Cloudflare D1 database.</li>
      <li><strong>Temporary Media Staging:</strong> Photos and rendered videos staged in Cloudflare R2 for platform API upload are deleted automatically once publishing finishes, and any remaining temporary media expires automatically within 24 hours via storage lifecycle rules.</li>
      <li><strong>Ephemeral Render Storage:</strong> Temporary files created during video rendering are removed immediately after job completion.</li>
      <li><strong>Retention Period:</strong> Connected account metadata and encrypted tokens are kept only while the account remains connected or until you revoke access or request deletion.</li>
    </ul>

    <h2>4. Third-Party Platform Integrations / Layanan Pihak Ketiga</h2>
    <p>
      Aplikasi ini berkomunikasi langsung dengan API resmi pihak ketiga sesuai izin yang Anda berikan, yaitu:
      <strong>Meta Graph API</strong> (Facebook Page &amp; Instagram), <strong>Threads API</strong>,
      <strong>TikTok API</strong> (Login Kit &amp; Content Posting API), <strong>Telegram Bot API</strong>,
      dan <strong>Google Drive</strong>. Penggunaan data oleh masing-masing platform tunduk pada kebijakan privasi
      resmi platform tersebut.
    </p>

    <h2>5. How to Request Data Deletion / Cara Menghapus Data Anda</h2>
    <p>Anda dapat menghapus data dan mencabut akses kapan saja melalui salah satu cara berikut:</p>
    <ol>
      <li><strong>Langsung dari Bot Telegram:</strong> Jalankan perintah <code>/accounts</code> lalu pilih opsi putus akun untuk segera menghapus token terenkripsi dan metadata akun dari database kami.</li>
      <li><strong>Melalui Pengaturan Platform:</strong> Cabut izin aplikasi dari pengaturan keamanan akun <em>Facebook / Meta Business Integrations</em>, <em>Instagram</em>, <em>Threads</em>, atau <em>TikTok → Settings &amp; Privacy → Security → Manage App Permissions</em>.</li>
      <li><strong>Permintaan Email Manual:</strong> Kirim email ke <a href="mailto:${escapeHtml(CONTACT_EMAIL)}">${escapeHtml(CONTACT_EMAIL)}</a> dengan subjek <code>Data Deletion Request - ${escapeHtml(APP_NAME)}</code> beserta ID akun/halaman terkait. Permintaan akan diproses maksimal dalam 7 hari kerja.</li>
    </ol>
    <p>
      Panduan lengkap tersedia di halaman <a href="${escapeHtml(base)}/data-deletion">Data Deletion Instructions</a>.
    </p>

    <h2>6. Changes &amp; Contact Information / Perubahan &amp; Kontak</h2>
    <p>
      Kami dapat memperbarui Kebijakan Privasi ini sewaktu-waktu apabila ada perubahan fitur atau integrasi platform.
      Versi terbaru akan selalu tersedia di URL ini. Jika ada pertanyaan mengenai privasi atau data Anda, hubungi kami di
      <a href="mailto:${escapeHtml(CONTACT_EMAIL)}">${escapeHtml(CONTACT_EMAIL)}</a>.
    </p>
  `;

  return renderLegalHtml(
    "Privacy Policy",
    `Privacy Policy for ${APP_NAME} covering Meta (Facebook, Instagram, Threads) and TikTok integrations.`,
    body,
    origin,
    method,
  );
}

export function renderTermsOfServicePage(origin: string, method = "GET"): Response {
  const base = normalizeOrigin(origin);
  const body = `
    <h1>Terms of Service / Ketentuan Layanan</h1>
    <p class="meta">Effective &amp; Last Updated: ${escapeHtml(LAST_UPDATED)} &middot; App: ${escapeHtml(APP_NAME)}</p>

    <p>
      Dengan menggunakan <strong>${escapeHtml(APP_NAME)}</strong>, Anda menyetujui ketentuan berikut terkait
      pembuatan aset media dan publikasi konten otomatis ke platform media sosial yang Anda hubungkan
      (termasuk Facebook Page, Instagram, Threads, dan TikTok).
    </p>
    <p>
      <em>By using <strong>${escapeHtml(APP_NAME)}</strong>, you agree to these Terms of Service governing automated
      content preparation and publishing to your connected social media accounts (including Facebook, Instagram,
      Threads, and TikTok).</em>
    </p>

    <h2>1. Authorized Use / Penggunaan yang Diizinkan</h2>
    <ul>
      <li>Layanan ini ditujukan khusus bagi operator resmi yang berwenang mengelola akun atau halaman media sosial miliknya sendiri.</li>
      <li>Anda bertanggung jawab penuh atas seluruh teks, foto, video, audio, dan hashtag yang diunggah atau dipublikasikan melalui aplikasi ini.</li>
    </ul>

    <h2>2. Content &amp; Platform Compliance / Kepatuhan Platform</h2>
    <ul>
      <li>Anda wajib mematuhi seluruh pedoman komunitas, ketentuan pengembang, dan aturan hak cipta masing-masing platform (termasuk <strong>Meta Platform Terms</strong>, <strong>Instagram/Threads Terms</strong>, dan <strong>TikTok Community Guidelines &amp; Terms of Service</strong>).</li>
      <li>Dilarang menggunakan aplikasi ini untuk spam, konten ilegal, pelanggaran hak cipta, atau penyalahgunaan API pihak ketiga.</li>
    </ul>

    <h2>3. Account Connection &amp; Revocation / Koneksi &amp; Pencabutan Akses</h2>
    <p>
      Koneksi akun dilakukan secara sukarela melalui autentikasi resmi OAuth 2.0 milik masing-masing platform.
      Anda dapat memutus koneksi kapan saja melalui perintah <code>/accounts</code> di bot Telegram atau langsung
      dari pengaturan izin aplikasi di Facebook, Instagram, Threads, maupun TikTok.
    </p>

    <h2>4. Privacy &amp; Data Handling / Privasi &amp; Data</h2>
    <p>
      Pengelolaan data pribadi dan token akses diatur secara rinci dalam
      <a href="${escapeHtml(base)}/privacy">Privacy Policy</a> dan
      <a href="${escapeHtml(base)}/data-deletion">Data Deletion Instructions</a> kami.
    </p>

    <h2>5. Service Availability &amp; Disclaimer / Ketersediaan &amp; Batasan Tanggung Jawab</h2>
    <p>
      Layanan disediakan sebagaimana adanya (<em>"as is"</em>). Kami tidak bertanggung jawab atas gangguan sementara,
      perubahan kebijakan, pembatasan kuota, atau downtime dari API pihak ketiga (Meta, TikTok, Google Drive, Telegram).
    </p>

    <h2>6. Contact / Kontak</h2>
    <p>
      Pertanyaan terkait Ketentuan Layanan ini dapat dikirimkan ke
      <a href="mailto:${escapeHtml(CONTACT_EMAIL)}">${escapeHtml(CONTACT_EMAIL)}</a>.
    </p>
  `;

  return renderLegalHtml(
    "Terms of Service",
    `Terms of Service for ${APP_NAME}.`,
    body,
    origin,
    method,
  );
}

export function renderDataDeletionPage(
  origin: string,
  confirmationCode?: string | null,
  method = "GET",
): Response {
  const base = normalizeOrigin(origin);
  const cleanCode = confirmationCode?.trim().slice(0, 64) || "";
  const statusBanner = cleanCode
    ? `<div class="notice">
         <strong>Status Permintaan Penghapusan Data / Deletion Request Status:</strong><br/>
         Kode konfirmasi / Confirmation Code: <code>${escapeHtml(cleanCode)}</code><br/>
         Permintaan Anda telah dicatat. Token koneksi yang tersimpan dapat juga langsung dihapus lewat bot Telegram (<code>/accounts</code>) atau hubungi <a href="mailto:${escapeHtml(CONTACT_EMAIL)}">${escapeHtml(CONTACT_EMAIL)}</a> dengan menyertakan kode ini.
       </div>`
    : "";

  const body = `
    <h1>Data Deletion Instructions / Panduan Penghapusan Data</h1>
    <p class="meta">Last Updated: ${escapeHtml(LAST_UPDATED)} &middot; App: ${escapeHtml(APP_NAME)}</p>
    ${statusBanner}
    <p>
      Sesuai kebijakan privasi <strong>${escapeHtml(APP_NAME)}</strong> serta persyaratan Meta Platforms dan TikTok,
      Anda dapat menghapus seluruh data akun dan token OAuth yang tersimpan dengan langkah-langkah berikut:
    </p>

    <h2>Opsi 1 — Hapus Langsung dari Telegram Bot (Instan)</h2>
    <ol>
      <li>Buka chat bot Telegram <strong>${escapeHtml(APP_NAME)}</strong>.</li>
      <li>Kirim perintah <code>/accounts</code>.</li>
      <li>Tekan tombol putus koneksi (<em>Disconnect</em>) pada platform terkait (Facebook Page, Instagram, Threads, atau TikTok). Token terenkripsi dan metadata akun akan langsung dihapus dari database.</li>
    </ol>

    <h2>Opsi 2 — Cabut Izin dari Pengaturan Platform</h2>
    <ul>
      <li><strong>Facebook / Instagram:</strong> Buka <em>Settings &amp; Privacy → Settings → Business Integrations / Apps and Websites</em>, cari <strong>${escapeHtml(APP_NAME)}</strong>, lalu klik <strong>Remove</strong>.</li>
      <li><strong>TikTok:</strong> Buka <em>Profile → Menu → Settings and Privacy → Security and Permissions → Apps and Services Permissions</em>, pilih <strong>${escapeHtml(APP_NAME)}</strong>, lalu klik <strong>Remove Access</strong>.</li>
    </ul>

    <h2>Opsi 3 — Permintaan Penghapusan Manual via Email</h2>
    <p>
      Kirim email ke <a href="mailto:${escapeHtml(CONTACT_EMAIL)}">${escapeHtml(CONTACT_EMAIL)}</a> dengan subjek
      <code>Data Deletion Request - ${escapeHtml(APP_NAME)}</code> dan sertakan platform serta Account/Page ID Anda.
      Seluruh data terkait akan dihapus permanen maksimal dalam <strong>7 hari kerja</strong>.
    </p>

    <p>Lihat juga <a href="${escapeHtml(base)}/privacy">Privacy Policy</a> dan <a href="${escapeHtml(base)}/terms">Terms of Service</a>.</p>
  `;

  return renderLegalHtml(
    "Data Deletion Instructions",
    `How to revoke access and delete stored data in ${APP_NAME}.`,
    body,
    origin,
    method,
    cleanCode ? "no-store" : "public, max-age=3600",
  );
}
