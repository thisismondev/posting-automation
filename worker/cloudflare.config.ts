import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  accountId: "df66ba4d937e27c9af8655332113a496",
  worker: {
    name: "posting-misi-bot",
    entrypoint,
    compatibilityDate: "2026-12-24",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true, headSamplingRate: 0.05 },
      issues: { enabled: true },
    },
    env: {
      DB: bindings.d1({
        id: "943403df-6be3-4ec8-a808-820226b7bf72",
        name: "posting-misi-db",
      }),
      MEDIA_BUCKET: bindings.r2({
        name: "posting-misi-media",
      }),
      RENDER_SERVICE_URL: bindings.secret(),
      TELEGRAM_BOT_TOKEN: bindings.secret(),
      TELEGRAM_WEBHOOK_SECRET: bindings.secret(),
      ALLOWED_USER_IDS: bindings.secret(),
      WORKER_CALLBACK_SECRET: bindings.secret(),
      TOKEN_ENCRYPTION_KEY: bindings.secret(),
      META_APP_ID: bindings.secret(),
      META_APP_SECRET: bindings.secret(),
      THREADS_APP_ID: bindings.secret(),
      THREADS_APP_SECRET: bindings.secret(),
      TIKTOK_CLIENT_KEY: bindings.secret(),
      TIKTOK_CLIENT_SECRET: bindings.secret(),
    },
  },
});
