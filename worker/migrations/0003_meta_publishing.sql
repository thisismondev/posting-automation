-- Tambah manifest media R2 & message_id laporan link pada tabel jobs
ALTER TABLE jobs ADD COLUMN media_manifest_json TEXT;
ALTER TABLE jobs ADD COLUMN report_message_id INTEGER;

-- State CSRF one-time untuk alur OAuth Meta & Threads (TTL 10 menit)
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Akun medsos terhubung (token terenkripsi AES-256-GCM)
CREATE TABLE IF NOT EXISTS social_accounts (
  provider TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  access_token_enc TEXT NOT NULL,
  expires_at TEXT,
  refreshed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Riwayat & status publish per platform untuk tiap render job
CREATE TABLE IF NOT EXISTS publish_jobs (
  id TEXT PRIMARY KEY,
  render_job_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  remote_post_ids_json TEXT,
  remote_post_urls_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_publish_jobs_render_job_id ON publish_jobs (render_job_id);
CREATE INDEX IF NOT EXISTS idx_publish_jobs_status ON publish_jobs (status);
