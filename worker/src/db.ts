import type { JobFileMeta, JobRow, JobStatus, UserSessionRow, WizardState } from "./types.ts";

export async function getUserSession(
  db: D1Database,
  userId: string,
): Promise<UserSessionRow | null> {
  return db
    .prepare(
      `SELECT user_id, chat_id, state, pending_drive_url, wake_message_id, updated_at
       FROM user_sessions WHERE user_id = ?`,
    )
    .bind(userId)
    .first<UserSessionRow>();
}

export async function upsertUserSession(
  db: D1Database,
  params: {
    userId: string;
    chatId: string;
    state: WizardState;
    pendingDriveUrl: string | null;
    wakeMessageId?: number | null;
  },
): Promise<void> {
  const now = new Date().toISOString();
  const wakeMessageId = params.wakeMessageId ?? null;
  await db
    .prepare(
      `INSERT INTO user_sessions (user_id, chat_id, state, pending_drive_url, wake_message_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         chat_id = excluded.chat_id,
         state = excluded.state,
         pending_drive_url = excluded.pending_drive_url,
         wake_message_id = excluded.wake_message_id,
         updated_at = excluded.updated_at`,
    )
    .bind(params.userId, params.chatId, params.state, params.pendingDriveUrl, wakeMessageId, now)
    .run();
}

export async function promoteWakingSessionToAskDrive(
  db: D1Database,
  userId: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  const res = await db
    .prepare(
      `UPDATE user_sessions
       SET state = 'ASK_DRIVE_URL',
           pending_drive_url = NULL,
           updated_at = ?
       WHERE user_id = ? AND state = 'WAKING_RENDER'`,
    )
    .bind(now, userId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function listWakingSessions(
  db: D1Database,
  maxAgeSeconds = 600,
): Promise<UserSessionRow[]> {
  const cutoffIso = new Date(Date.now() - maxAgeSeconds * 1000).toISOString();
  const res = await db
    .prepare(
      `SELECT user_id, chat_id, state, pending_drive_url, wake_message_id, updated_at
       FROM user_sessions
       WHERE state = 'WAKING_RENDER' AND updated_at >= ?
       ORDER BY updated_at ASC`,
    )
    .bind(cutoffIso)
    .all<UserSessionRow>();
  return res.results ?? [];
}

export async function clearUserSession(db: D1Database, userId: string): Promise<boolean> {
  const res = await db
    .prepare("DELETE FROM user_sessions WHERE user_id = ?")
    .bind(userId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function createJob(
  db: D1Database,
  params: {
    id: string;
    userId: string;
    chatId: string;
    statusMessageId: number | null;
    driveUrl: string;
    hashtag: string;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO jobs (
         id, user_id, chat_id, status_message_id, drive_url, hashtag,
         status, files_json, elapsed_seconds, error_message, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, ?, ?)`,
    )
    .bind(
      params.id,
      params.userId,
      params.chatId,
      params.statusMessageId,
      params.driveUrl,
      params.hashtag,
      now,
      now,
    )
    .run();
}

export async function getJobById(db: D1Database, jobId: string): Promise<JobRow | null> {
  return db
    .prepare(
      `SELECT id, user_id, chat_id, status_message_id, drive_url, hashtag,
              status, files_json, elapsed_seconds, error_message, created_at, updated_at
       FROM jobs WHERE id = ?`,
    )
    .bind(jobId)
    .first<JobRow>();
}

export async function markJobRunning(db: D1Database, jobId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const res = await db
    .prepare(
      "UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'",
    )
    .bind(now, jobId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function listQueuedJobs(db: D1Database, limit = 5): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT id FROM jobs
       WHERE status = 'queued'
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: string }>();
  return (res.results ?? []).map((row) => row.id);
}

export async function expireStaleJobs(db: D1Database, maxAgeMinutes = 15): Promise<number> {
  const now = new Date().toISOString();
  const cutoffIso = new Date(Date.now() - maxAgeMinutes * 60 * 1000).toISOString();
  const res = await db
    .prepare(
      `UPDATE jobs
       SET status = 'failed',
           error_message = 'Timeout: job melewati batas 15 menit (mesin render idle/restart)',
           updated_at = ?
       WHERE status IN ('queued', 'running') AND updated_at < ?`,
    )
    .bind(now, cutoffIso)
    .run();
  return res.meta?.changes ?? 0;
}

export async function resetActiveJobs(db: D1Database): Promise<number> {
  const now = new Date().toISOString();
  const res = await db
    .prepare(
      `UPDATE jobs
       SET status = 'failed',
           error_message = 'Direset manual melalui tombol /status Telegram',
           updated_at = ?
       WHERE status IN ('queued', 'running')`,
    )
    .bind(now)
    .run();
  return res.meta?.changes ?? 0;
}

export async function updateJobResult(
  db: D1Database,
  params: {
    jobId: string;
    status: Extract<JobStatus, "completed" | "failed">;
    files?: JobFileMeta[];
    elapsedSeconds?: number;
    errorMessage?: string;
  },
): Promise<boolean> {
  const now = new Date().toISOString();
  const filesJson = params.files ? JSON.stringify(params.files) : null;
  const res = await db
    .prepare(
      `UPDATE jobs
       SET status = ?,
           files_json = COALESCE(?, files_json),
           elapsed_seconds = COALESCE(?, elapsed_seconds),
           error_message = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      params.status,
      filesJson,
      params.elapsedSeconds ?? null,
      params.errorMessage ?? null,
      now,
      params.jobId,
    )
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function countActiveJobs(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('queued', 'running')")
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

export async function getLatestJob(db: D1Database): Promise<JobRow | null> {
  return db
    .prepare(
      `SELECT id, user_id, chat_id, status_message_id, drive_url, hashtag,
              status, files_json, elapsed_seconds, error_message, created_at, updated_at
       FROM jobs ORDER BY created_at DESC LIMIT 1`,
    )
    .first<JobRow>();
}
