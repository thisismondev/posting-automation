export type SocialProvider = "facebook_page" | "instagram" | "threads" | "tiktok";
export type OAuthProvider = "meta" | "threads" | "tiktok";
export type TikTokPostMode = "inbox" | "direct";
export type PublishJobStatus = "queued" | "publishing" | "published" | "failed";

export interface WorkerEnv {
  DB: D1Database;
  MEDIA_BUCKET?: R2Bucket;
  RENDER_SERVICE_URL: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  ALLOWED_USER_IDS?: string;
  WORKER_CALLBACK_SECRET: string;
  TOKEN_ENCRYPTION_KEY?: string;
  OAUTH_CALLBACK_BASE_URL?: string;
  META_APP_ID?: string;
  META_APP_SECRET?: string;
  META_GRAPH_VERSION?: string;
  THREADS_APP_ID?: string;
  THREADS_APP_SECRET?: string;
  TIKTOK_CLIENT_KEY?: string;
  TIKTOK_CLIENT_SECRET?: string;
  TIKTOK_POST_MODE?: string;
  TIKTOK_PRIVACY_LEVEL?: string;
  TIKTOK_SCOPES?: string;
}

export type WizardState = "WAKING_RENDER" | "ASK_DRIVE_URL" | "ASK_HASHTAG";

export interface UserSessionRow {
  user_id: string;
  chat_id: string;
  state: WizardState;
  pending_drive_url: string | null;
  wake_message_id: number | null;
  updated_at: string;
}

export type JobStatus = "queued" | "running" | "completed" | "failed";

export interface JobFileMeta {
  name: string;
  size: string;
}

export interface MediaManifestItem {
  name: string;
  r2_key: string;
  content_type: string;
  size_bytes?: number;
}

export interface MediaManifest {
  photos: MediaManifestItem[];
  videos: MediaManifestItem[];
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
  media_manifest_json?: string | null;
  report_message_id?: number | null;
  publish_status_message_id?: number | null;
  created_at: string;
  updated_at: string;
}

export interface OAuthStateRow {
  state: string;
  provider: OAuthProvider;
  user_id: string;
  chat_id: string;
  expires_at: string;
  code_verifier?: string | null;
}

export interface SocialAccountRow {
  provider: SocialProvider;
  account_id: string;
  account_name: string;
  access_token_enc: string;
  expires_at: string | null;
  refresh_token_enc?: string | null;
  refresh_expires_at?: string | null;
  refreshed_at: string;
  updated_at: string;
}

export interface PublishJobRow {
  id: string;
  render_job_id: string;
  provider: SocialProvider;
  status: PublishJobStatus;
  remote_post_ids_json: string | null;
  remote_post_urls_json: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export type InlineKeyboardButtonStyle = "primary" | "success" | "danger";

export interface CopyTextButton {
  text: string;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
  copy_text?: CopyTextButton;
  style?: InlineKeyboardButtonStyle;
}

export type TelegramChatAction = "typing" | "upload_photo" | "upload_video" | "upload_document";

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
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

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface JobCallbackPayload {
  job_id: string;
  status: "completed" | "failed";
  elapsed_seconds?: number;
  files?: JobFileMeta[];
  media_manifest?: MediaManifest;
  error_message?: string;
  telegram_notified?: boolean;
}

export interface PublishJobCallbackPayload {
  publish_job_id: string;
  status: "published" | "failed";
  remote_post_ids?: string[];
  remote_post_urls?: string[];
  error_message?: string;
}
