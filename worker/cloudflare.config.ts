import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  accountId: "df66ba4d937e27c9af8655332113a496",
  worker: {
    name: "posting-misi-bot",
    entrypoint,
    compatibilityDate: "2026-12-23",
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
      GITHUB_OWNER: "thisismondev",
      GITHUB_REPO: "posting-automation",
      GITHUB_WORKFLOW_FILE: "render-konten.yml",
      GITHUB_REF: "main",
      TELEGRAM_BOT_TOKEN: bindings.secret(),
      TELEGRAM_WEBHOOK_SECRET: bindings.secret(),
      ALLOWED_USER_IDS: bindings.secret(),
      GITHUB_TOKEN: bindings.secret(),
      WORKER_CALLBACK_SECRET: bindings.secret(),
    },
  },
});
