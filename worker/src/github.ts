import type { WorkerEnv } from "./types.ts";

const GITHUB_API_BASE = "https://api.github.com";

export interface RepoAudioFile {
  name: string;
  size: number;
}

function buildGithubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "posting-misi-worker",
  };
}

export async function triggerRenderWorkflow(env: WorkerEnv, jobId: string): Promise<void> {
  const url =
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(env.GITHUB_OWNER)}/` +
    `${encodeURIComponent(env.GITHUB_REPO)}/actions/workflows/` +
    `${encodeURIComponent(env.GITHUB_WORKFLOW_FILE)}/dispatches`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      ...buildGithubHeaders(env.GITHUB_TOKEN),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ref: env.GITHUB_REF,
      inputs: {
        job_id: jobId,
      },
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`GitHub workflow_dispatch gagal (${response.status}): ${errText.slice(0, 300)}`);
  }
}

export async function listRepoAudioFiles(env: WorkerEnv): Promise<RepoAudioFile[]> {
  const url =
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(env.GITHUB_OWNER)}/` +
    `${encodeURIComponent(env.GITHUB_REPO)}/contents/audio?ref=${encodeURIComponent(env.GITHUB_REF)}`;

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "posting-misi-worker",
  };
  if (env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }

  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Gagal membaca daftar audio dari GitHub (${response.status}).`);
  }

  const entries = (await response.json()) as Array<{
    type?: string;
    name?: string;
    size?: number;
  }>;

  if (!Array.isArray(entries)) {
    return [];
  }

  return entries
    .filter(
      (item): item is { type: string; name: string; size: number } =>
        item.type === "file" &&
        typeof item.name === "string" &&
        item.name.toLowerCase().endsWith(".mp3") &&
        typeof item.size === "number",
    )
    .map((item) => ({ name: item.name, size: item.size }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
