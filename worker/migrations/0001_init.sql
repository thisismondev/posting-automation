-- State wizard 2 langkah (/buat -> link Drive -> hashtag)
CREATE TABLE IF NOT EXISTS user_sessions (
  user_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  state TEXT NOT NULL,
  pending_drive_url TEXT,
  updated_at TEXT NOT NULL
);

-- Riwayat & status job render
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  status_message_id INTEGER,
  drive_url TEXT NOT NULL,
  hashtag TEXT NOT NULL,
  status TEXT NOT NULL,
  files_json TEXT,
  elapsed_seconds REAL,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status);
