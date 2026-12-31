import type {
  JobFileMeta,
  JobRow,
  JobStatus,
  MediaManifest,
  OAuthProvider,
  OAuthStateRow,
  PublishJobRow,
  PublishJobStatus,
  SocialAccountRow,
  SocialProvider,
  UserSessionRow,
  WizardState,
} from "./types.ts";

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
              status, files_json, elapsed_seconds, error_message,
              media_manifest_json, report_message_id, publish_status_message_id,
              created_at, updated_at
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
    mediaManifest?: MediaManifest;
    elapsedSeconds?: number;
    errorMessage?: string;
  },
): Promise<boolean> {
  const now = new Date().toISOString();
  const filesJson = params.files ? JSON.stringify(params.files) : null;
  const manifestJson = params.mediaManifest ? JSON.stringify(params.mediaManifest) : null;
  const res = await db
    .prepare(
      `UPDATE jobs
       SET status = ?,
           files_json = COALESCE(?, files_json),
           media_manifest_json = COALESCE(?, media_manifest_json),
           elapsed_seconds = COALESCE(?, elapsed_seconds),
           error_message = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      params.status,
      filesJson,
      manifestJson,
      params.elapsedSeconds ?? null,
      params.errorMessage ?? null,
      now,
      params.jobId,
    )
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function setJobReportMessageId(
  db: D1Database,
  jobId: string,
  reportMessageId: number,
): Promise<void> {
  await db
    .prepare("UPDATE jobs SET report_message_id = ? WHERE id = ?")
    .bind(reportMessageId, jobId)
    .run();
}

export async function setJobPublishStatusMessageId(
  db: D1Database,
  jobId: string,
  publishStatusMessageId: number,
): Promise<void> {
  await db
    .prepare("UPDATE jobs SET publish_status_message_id = ? WHERE id = ?")
    .bind(publishStatusMessageId, jobId)
    .run();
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
              status, files_json, elapsed_seconds, error_message,
              media_manifest_json, report_message_id, publish_status_message_id,
              created_at, updated_at
       FROM jobs ORDER BY created_at DESC LIMIT 1`,
    )
    .first<JobRow>();
}

export async function createOAuthState(
  db: D1Database,
  params: {
    state: string;
    provider: OAuthProvider;
    userId: string;
    chatId: string;
    ttlSeconds?: number;
    codeVerifier?: string | null;
  },
): Promise<void> {
  const expiresAt = new Date(Date.now() + (params.ttlSeconds ?? 600) * 1000).toISOString();
  await db
    .prepare(
      `INSERT INTO oauth_states (state, provider, user_id, chat_id, expires_at, code_verifier)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      params.state,
      params.provider,
      params.userId,
      params.chatId,
      expiresAt,
      params.codeVerifier ?? null,
    )
    .run();
}

export async function pruneExpiredOAuthStates(db: D1Database): Promise<number> {
  const now = new Date().toISOString();
  const res = await db
    .prepare("DELETE FROM oauth_states WHERE expires_at < ?")
    .bind(now)
    .run();
  return res.meta?.changes ?? 0;
}

export async function consumeOAuthState(
  db: D1Database,
  state: string,
  expectedProvider: OAuthProvider,
  expectedUserId?: string,
): Promise<OAuthStateRow | null> {
  const row = await db
    .prepare(
      `SELECT state, provider, user_id, chat_id, expires_at, code_verifier
       FROM oauth_states WHERE state = ?`,
    )
    .bind(state)
    .first<OAuthStateRow>();
  if (!row) {
    return null;
  }
  if (row.provider !== expectedProvider) {
    return null;
  }
  if (expectedUserId && row.user_id !== expectedUserId) {
    return null;
  }

  await db.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();

  const expMs = Date.parse(row.expires_at);
  if (!Number.isFinite(expMs) || expMs < Date.now()) {
    return null;
  }
  return row;
}

export async function upsertSocialAccount(
  db: D1Database,
  params: {
    provider: SocialProvider;
    accountId: string;
    accountName: string;
    accessTokenEnc: string;
    expiresAt: string | null;
    refreshTokenEnc?: string | null;
    refreshExpiresAt?: string | null;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO social_accounts (
         provider, account_id, account_name, access_token_enc, expires_at,
         refresh_token_enc, refresh_expires_at, refreshed_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         account_id = excluded.account_id,
         account_name = excluded.account_name,
         access_token_enc = excluded.access_token_enc,
         expires_at = excluded.expires_at,
         refresh_token_enc = excluded.refresh_token_enc,
         refresh_expires_at = excluded.refresh_expires_at,
         refreshed_at = excluded.refreshed_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      params.provider,
      params.accountId,
      params.accountName,
      params.accessTokenEnc,
      params.expiresAt,
      params.refreshTokenEnc ?? null,
      params.refreshExpiresAt ?? null,
      now,
      now,
    )
    .run();
}

export async function getSocialAccount(
  db: D1Database,
  provider: SocialProvider,
): Promise<SocialAccountRow | null> {
  return db
    .prepare(
      `SELECT provider, account_id, account_name, access_token_enc, expires_at,
              refresh_token_enc, refresh_expires_at, refreshed_at, updated_at
       FROM social_accounts WHERE provider = ?`,
    )
    .bind(provider)
    .first<SocialAccountRow>();
}

export async function listSocialAccounts(db: D1Database): Promise<SocialAccountRow[]> {
  const res = await db
    .prepare(
      `SELECT provider, account_id, account_name, access_token_enc, expires_at,
              refresh_token_enc, refresh_expires_at, refreshed_at, updated_at
       FROM social_accounts ORDER BY provider ASC`,
    )
    .all<SocialAccountRow>();
  return res.results ?? [];
}

export async function deleteSocialAccount(
  db: D1Database,
  provider: SocialProvider,
): Promise<boolean> {
  const res = await db
    .prepare("DELETE FROM social_accounts WHERE provider = ?")
    .bind(provider)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function createPublishJob(
  db: D1Database,
  params: {
    id: string;
    renderJobId: string;
    provider: SocialProvider;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO publish_jobs (
         id, render_job_id, provider, status, remote_post_ids_json, remote_post_urls_json,
         error_message, created_at, updated_at
       ) VALUES (?, ?, ?, 'queued', NULL, NULL, NULL, ?, ?)`,
    )
    .bind(params.id, params.renderJobId, params.provider, now, now)
    .run();
}

export async function getPublishJobById(
  db: D1Database,
  publishJobId: string,
): Promise<PublishJobRow | null> {
  return db
    .prepare(
      `SELECT id, render_job_id, provider, status, remote_post_ids_json, remote_post_urls_json,
              error_message, created_at, updated_at
       FROM publish_jobs WHERE id = ?`,
    )
    .bind(publishJobId)
    .first<PublishJobRow>();
}

export async function markPublishJobPublishing(
  db: D1Database,
  publishJobId: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  const res = await db
    .prepare(
      "UPDATE publish_jobs SET status = 'publishing', updated_at = ? WHERE id = ? AND status = 'queued'",
    )
    .bind(now, publishJobId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function updatePublishJobResult(
  db: D1Database,
  params: {
    publishJobId: string;
    status: Extract<PublishJobStatus, "published" | "failed">;
    remotePostIds?: string[];
    remotePostUrls?: string[];
    errorMessage?: string;
  },
): Promise<boolean> {
  const now = new Date().toISOString();
  const idsJson = params.remotePostIds ? JSON.stringify(params.remotePostIds) : null;
  const urlsJson = params.remotePostUrls ? JSON.stringify(params.remotePostUrls) : null;
  const res = await db
    .prepare(
      `UPDATE publish_jobs
       SET status = ?,
           remote_post_ids_json = COALESCE(?, remote_post_ids_json),
           remote_post_urls_json = COALESCE(?, remote_post_urls_json),
           error_message = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      params.status,
      idsJson,
      urlsJson,
      params.errorMessage ?? null,
      now,
      params.publishJobId,
    )
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function listPublishJobsForRenderJob(
  db: D1Database,
  renderJobId: string,
): Promise<PublishJobRow[]> {
  const res = await db
    .prepare(
      `SELECT id, render_job_id, provider, status, remote_post_ids_json, remote_post_urls_json,
              error_message, created_at, updated_at
       FROM publish_jobs WHERE render_job_id = ? ORDER BY created_at ASC`,
    )
    .bind(renderJobId)
    .all<PublishJobRow>();
  return res.results ?? [];
}

export async function listQueuedPublishJobs(db: D1Database, limit = 10): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT id FROM publish_jobs
       WHERE status = 'queued'
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: string }>();
  return (res.results ?? []).map((row) => row.id);
}

export async function expireStalePublishJobs(db: D1Database, maxAgeMinutes = 15): Promise<number> {
  const now = new Date().toISOString();
  const cutoffIso = new Date(Date.now() - maxAgeMinutes * 60 * 1000).toISOString();
  const res = await db
    .prepare(
      `UPDATE publish_jobs
       SET status = 'failed',
           error_message = 'Timeout: publish job melewati batas 15 menit',
           updated_at = ?
       WHERE status IN ('queued', 'publishing') AND updated_at < ?`,
    )
    .bind(now, cutoffIso)
    .run();
  return res.meta?.changes ?? 0;
}
