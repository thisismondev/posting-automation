import type { WorkerEnv } from "./types.ts";

export interface RenderAudioFile {
  name: string;
  size: number;
}

export type RenderWakeResult =
  | { status: "ready" }
  | { status: "waking" }
  | { status: "error"; message: string };

export type RenderDispatchResult =
  | { status: "accepted"; queuePosition: number }
  | { status: "cold_start_pending" }
  | { status: "error"; message: string };

export type RenderAudioListResult =
  | { status: "ok"; files: RenderAudioFile[] }
  | { status: "sleeping" }
  | { status: "error"; message: string };

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === "TimeoutError" || error.name === "AbortError";
}

export function resolveRenderBaseUrl(env: WorkerEnv): string | null {
  const raw = env.RENDER_SERVICE_URL?.trim();
  if (!raw) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export async function pingRenderHealth(
  env: WorkerEnv,
  timeoutMs = 24_000,
): Promise<RenderWakeResult> {
  const baseUrl = resolveRenderBaseUrl(env);
  if (!baseUrl) {
    return {
      status: "error",
      message: "Secret RENDER_SERVICE_URL belum dikonfigurasi di Cloudflare Worker.",
    };
  }

  try {
    const response = await fetch(`${baseUrl}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.ok) {
      return { status: "ready" };
    }

    const bodyText = (await response.text()).trim().slice(0, 200);
    return {
      status: "error",
      message: `Mesin render merespons HTTP ${response.status}${bodyText ? `: ${bodyText}` : ""}`,
    };
  } catch (error) {
    if (isTimeoutError(error)) {
      return { status: "waking" };
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      message: `Gagal menghubungi mesin render: ${errMsg.slice(0, 200)}`,
    };
  }
}

export async function triggerRenderJob(
  env: WorkerEnv,
  jobId: string,
  timeoutMs = 24_000,
): Promise<RenderDispatchResult> {
  const baseUrl = resolveRenderBaseUrl(env);
  if (!baseUrl) {
    return {
      status: "error",
      message: "Secret RENDER_SERVICE_URL belum dikonfigurasi di Cloudflare Worker.",
    };
  }

  try {
    const response = await fetch(`${baseUrl}/render`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
      },
      body: JSON.stringify({ job_id: jobId }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.ok) {
      let queuePosition = 0;
      try {
        const data = (await response.json()) as { queue_position?: unknown };
        if (typeof data.queue_position === "number") {
          queuePosition = data.queue_position;
        }
      } catch {
        // abaikan jika body bukan JSON
      }
      return { status: "accepted", queuePosition };
    }

    const errText = (await response.text()).trim().slice(0, 300);
    return {
      status: "error",
      message: `Render /render gagal (${response.status}): ${errText || "unknown error"}`,
    };
  } catch (error) {
    if (isTimeoutError(error)) {
      return { status: "cold_start_pending" };
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      message: `Gagal mengirim job ke Render: ${errMsg.slice(0, 250)}`,
    };
  }
}

export async function triggerPublishJob(
  env: WorkerEnv,
  publishJobId: string,
  timeoutMs = 24_000,
): Promise<RenderDispatchResult> {
  const baseUrl = resolveRenderBaseUrl(env);
  if (!baseUrl) {
    return {
      status: "error",
      message: "Secret RENDER_SERVICE_URL belum dikonfigurasi di Cloudflare Worker.",
    };
  }

  try {
    const response = await fetch(`${baseUrl}/publish`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
      },
      body: JSON.stringify({ publish_job_id: publishJobId }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.ok) {
      let queuePosition = 0;
      try {
        const data = (await response.json()) as { queue_position?: unknown };
        if (typeof data.queue_position === "number") {
          queuePosition = data.queue_position;
        }
      } catch {
        // abaikan jika body bukan JSON
      }
      return { status: "accepted", queuePosition };
    }

    const errText = (await response.text()).trim().slice(0, 300);
    return {
      status: "error",
      message: `Render /publish gagal (${response.status}): ${errText || "unknown error"}`,
    };
  } catch (error) {
    if (isTimeoutError(error)) {
      return { status: "cold_start_pending" };
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      message: `Gagal mengirim publish job ke Render: ${errMsg.slice(0, 250)}`,
    };
  }
}

export async function listRenderAudioFiles(
  env: WorkerEnv,
  timeoutMs = 10_000,
): Promise<RenderAudioListResult> {
  const baseUrl = resolveRenderBaseUrl(env);
  if (!baseUrl) {
    return {
      status: "error",
      message: "Secret RENDER_SERVICE_URL belum dikonfigurasi di Cloudflare Worker.",
    };
  }

  try {
    const response = await fetch(`${baseUrl}/audio`, {
      method: "GET",
      headers: {
        "X-Callback-Secret": env.WORKER_CALLBACK_SECRET,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      return {
        status: "error",
        message: `Gagal membaca daftar audio dari Render (HTTP ${response.status}).`,
      };
    }

    const data = (await response.json()) as {
      files?: Array<{ name?: unknown; size?: unknown }>;
    };
    const entries = Array.isArray(data.files) ? data.files : [];
    const files = entries
      .filter(
        (item): item is { name: string; size: number } =>
          typeof item.name === "string" &&
          item.name.toLowerCase().endsWith(".mp3") &&
          typeof item.size === "number",
      )
      .sort((a, b) => a.name.localeCompare(b.name));

    return { status: "ok", files };
  } catch (error) {
    if (isTimeoutError(error)) {
      return { status: "sleeping" };
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      message: `Gagal menghubungi mesin render: ${errMsg.slice(0, 200)}`,
    };
  }
}
