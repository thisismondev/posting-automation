import { signMediaUrl, verifyMediaSignature } from "./crypto.ts";
import type { MediaManifest, MediaManifestItem, WorkerEnv } from "./types.ts";

const SAFE_JOB_ID_PATTERN = /^[0-9a-fA-F-]{16,64}$/;
const SAFE_FILENAME_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

export function isValidJobId(jobId: string): boolean {
  return SAFE_JOB_ID_PATTERN.test(jobId);
}

export function isValidMediaFilename(filename: string): boolean {
  return SAFE_FILENAME_PATTERN.test(filename) && !filename.includes("..");
}

export function buildJobMediaKey(jobId: string, filename: string): string {
  return `jobs/${jobId}/${filename}`;
}

export function inferMediaContentType(filename: string, headerValue?: string | null): string {
  if (headerValue && headerValue.trim()) {
    return headerValue.split(";")[0].trim();
  }
  const lower = filename.toLowerCase();
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return "application/octet-stream";
}

function getSigningSecret(env: WorkerEnv): string {
  return (env.TOKEN_ENCRYPTION_KEY?.trim() || env.WORKER_CALLBACK_SECRET).trim();
}

export async function handleInternalMediaPut(
  request: Request,
  env: WorkerEnv,
  jobId: string,
  filename: string,
): Promise<Response> {
  if (!env.MEDIA_BUCKET) {
    return Response.json(
      { ok: false, error: "R2 binding MEDIA_BUCKET belum dikonfigurasi." },
      { status: 503 },
    );
  }
  if (!isValidJobId(jobId) || !isValidMediaFilename(filename)) {
    return Response.json({ ok: false, error: "Invalid job_id or filename" }, { status: 400 });
  }
  if (!request.body) {
    return Response.json({ ok: false, error: "Empty media body" }, { status: 400 });
  }

  const key = buildJobMediaKey(jobId, filename);
  const contentType = inferMediaContentType(filename, request.headers.get("Content-Type"));
  const putResult = await env.MEDIA_BUCKET.put(key, request.body, {
    httpMetadata: {
      contentType,
      cacheControl: "public, max-age=3600",
    },
  });

  const workerOrigin = new URL(request.url).origin;
  const signedUrl = await signMediaUrl({
    workerOrigin,
    secret: getSigningSecret(env),
    jobId,
    filename,
    ttlSeconds: 3600,
  });

  return Response.json({
    ok: true,
    r2_key: key,
    content_type: contentType,
    size_bytes: putResult?.size ?? Number(request.headers.get("Content-Length") ?? 0),
    signed_url: signedUrl,
  });
}

function parseByteRange(
  rangeHeader: string | null,
  totalSize: number,
): { offset: number; length: number; end: number } | null {
  if (!rangeHeader || totalSize <= 0) {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return null;
  }
  const [, startStr, endStr] = match;
  let start = startStr ? Number(startStr) : 0;
  let end = endStr ? Number(endStr) : totalSize - 1;

  if (!startStr && endStr) {
    const suffixLen = Number(endStr);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize) {
    return null;
  }
  end = Math.min(end, totalSize - 1);
  if (end < start) {
    return null;
  }
  return { offset: start, length: end - start + 1, end };
}

export async function handleSignedMediaRequest(
  request: Request,
  env: WorkerEnv,
  jobId: string,
  filename: string,
): Promise<Response> {
  if (!env.MEDIA_BUCKET) {
    return new Response("Media bucket unavailable", { status: 503 });
  }
  if (!isValidJobId(jobId) || !isValidMediaFilename(filename)) {
    return new Response("Bad request", { status: 400 });
  }

  const url = new URL(request.url);
  const verified = await verifyMediaSignature({
    secret: getSigningSecret(env),
    jobId,
    filename,
    expParam: url.searchParams.get("exp"),
    sigParam: url.searchParams.get("sig"),
  });
  if (!verified.ok) {
    return new Response(verified.reason ?? "Forbidden", { status: 403 });
  }

  const key = buildJobMediaKey(jobId, filename);
  if (request.method === "HEAD") {
    const head = await env.MEDIA_BUCKET.head(key);
    if (!head) {
      return new Response("Not found", { status: 404 });
    }
    const headers = new Headers();
    headers.set("Content-Type", head.httpMetadata?.contentType ?? inferMediaContentType(filename));
    headers.set("Content-Length", String(head.size));
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "public, max-age=3600");
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    const head = await env.MEDIA_BUCKET.head(key);
    if (!head) {
      return new Response("Not found", { status: 404 });
    }
    const parsedRange = parseByteRange(rangeHeader, head.size);
    if (!parsedRange) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${head.size}` },
      });
    }

    const partial = await env.MEDIA_BUCKET.get(key, {
      range: { offset: parsedRange.offset, length: parsedRange.length },
    });
    if (!partial) {
      return new Response("Not found", { status: 404 });
    }

    const headers = new Headers();
    headers.set(
      "Content-Type",
      partial.httpMetadata?.contentType ?? inferMediaContentType(filename),
    );
    headers.set("Content-Length", String(parsedRange.length));
    headers.set("Content-Range", `bytes ${parsedRange.offset}-${parsedRange.end}/${head.size}`);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "public, max-age=3600");
    return new Response(partial.body, { status: 206, headers });
  }

  const object = await env.MEDIA_BUCKET.get(key);
  if (!object) {
    return new Response("Not found", { status: 404 });
  }

  const headers = new Headers();
  headers.set("Content-Type", object.httpMetadata?.contentType ?? inferMediaContentType(filename));
  headers.set("Content-Length", String(object.size));
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "public, max-age=3600");
  return new Response(object.body, { status: 200, headers });
}

export async function deleteJobMedia(bucket: R2Bucket | undefined, jobId: string): Promise<number> {
  if (!bucket || !isValidJobId(jobId)) {
    return 0;
  }
  const prefix = `jobs/${jobId}/`;
  const listed = await bucket.list({ prefix });
  const keys = listed.objects.map((obj) => obj.key);
  if (keys.length === 0) {
    return 0;
  }
  await bucket.delete(keys);
  return keys.length;
}

export interface SignedMediaItem extends MediaManifestItem {
  url: string;
}

export async function signManifestMediaUrls(
  env: WorkerEnv,
  workerOrigin: string,
  jobId: string,
  manifest: MediaManifest,
  ttlSeconds = 2 * 60 * 60,
): Promise<{ photos: SignedMediaItem[]; videos: SignedMediaItem[] }> {
  const secret = getSigningSecret(env);
  const signList = async (items: MediaManifestItem[]): Promise<SignedMediaItem[]> =>
    Promise.all(
      items.map(async (item) => ({
        ...item,
        url: await signMediaUrl({
          workerOrigin,
          secret,
          jobId,
          filename: item.name,
          ttlSeconds,
        }),
      })),
    );

  const [photos, videos] = await Promise.all([
    signList(manifest.photos),
    signList(manifest.videos),
  ]);
  return { photos, videos };
}
