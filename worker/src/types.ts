export interface WorkerEnv {
  DB: D1Database;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_WORKFLOW_FILE: string;
  GITHUB_REF: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  ALLOWED_USER_IDS?: string;
  GITHUB_TOKEN: string;
  WORKER_CALLBACK_SECRET: string;
}

export type WizardState = "ASK_DRIVE_URL" | "ASK_HASHTAG";

export interface UserSessionRow {
  user_id: string;
  chat_id: string;
  state: WizardState;
  pending_drive_url: string | null;
  updated_at: string;
}

export type JobStatus = "queued" | "running" | "completed" | "failed";

export interface JobFileMeta {
  name: string;
  size: string;
}

export interface JobRow {
  id: string;
  user_id: string;
  chat_id: string;
  status_message_id: number | null;
  drive_url: string;
  hashtag: string;
  status: JobStatus;
  files_json: string | null;
  elapsed_seconds: number | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface TelegramUser {
  id: number;
  first_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type?: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface JobCallbackPayload {
  job_id: string;
  status: "completed" | "failed";
  elapsed_seconds?: number;
  finished_at?: string;
  files?: JobFileMeta[];
  error_message?: string;
}
