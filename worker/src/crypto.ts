import { timingSafeSecretEqual } from "./auth.ts";

const ENC_PREFIX = "v1";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function fromBase64Url(encoded: string): Uint8Array {
  const padded = encoded.replaceAll("-", "+").replaceAll("_", "/");
  const mod = padded.length % 4;
  const full = mod === 0 ? padded : padded + "=".repeat(4 - mod);
  const binary = atob(full);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveAesKey(rawSecret: string): Promise<CryptoKey> {
  const trimmed = rawSecret.trim();
  if (!trimmed) {
    throw new Error("TOKEN_ENCRYPTION_KEY belum dikonfigurasi.");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(trimmed));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

async function deriveHmacKey(rawSecret: string): Promise<CryptoKey> {
  const trimmed = rawSecret.trim();
  if (!trimmed) {
    throw new Error("Signing secret belum dikonfigurasi.");
  }
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(trimmed),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export async function encryptSecret(plaintext: string, rawKey: string): Promise<string> {
  const key = await deriveAesKey(rawKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(plaintext);
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
  return `${ENC_PREFIX}:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(cipherBuf))}`;
}

export async function decryptSecret(encoded: string, rawKey: string): Promise<string> {
  const parts = encoded.split(":");
  if (parts.length !== 3 || parts[0] !== ENC_PREFIX) {
    throw new Error("Format token terenkripsi tidak valid.");
  }
  const key = await deriveAesKey(rawKey);
  const iv = fromBase64Url(parts[1]);
  const ciphertext = fromBase64Url(parts[2]);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    ciphertext as BufferSource,
  );
  return new TextDecoder().decode(plainBuf);
}

export function generateRandomState(byteLength = 24): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return toBase64Url(bytes);
}

export function generatePkceCodeVerifier(byteLength = 48): string {
  // 48 bytes -> 64 base64url chars (RFC 7636: 43-128 chars)
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return toBase64Url(bytes);
}

export async function computePkceCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

async function computeMediaSignature(
  secret: string,
  jobId: string,
  filename: string,
  expiresAtUnix: number,
): Promise<string> {
  const key = await deriveHmacKey(secret);
  const payload = `${jobId}/${filename}:${expiresAtUnix}`;
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return toBase64Url(new Uint8Array(sigBuf));
}

export async function signMediaUrl(params: {
  workerOrigin: string;
  secret: string;
  jobId: string;
  filename: string;
  ttlSeconds?: number;
  nowUnixSeconds?: number;
}): Promise<string> {
  const nowSec = params.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  const exp = nowSec + (params.ttlSeconds ?? 2 * 60 * 60);
  const sig = await computeMediaSignature(params.secret, params.jobId, params.filename, exp);
  const origin = params.workerOrigin.replace(/\/+$/, "");
  const encodedFile = encodeURIComponent(params.filename);
  return `${origin}/media/${params.jobId}/${encodedFile}?exp=${exp}&sig=${sig}`;
}

export async function verifyMediaSignature(params: {
  secret: string;
  jobId: string;
  filename: string;
  expParam: string | null;
  sigParam: string | null;
  nowUnixSeconds?: number;
}): Promise<{ ok: boolean; reason?: string }> {
  if (!params.expParam || !params.sigParam) {
    return { ok: false, reason: "Missing signature parameters" };
  }
  if (!/^\d+$/.test(params.expParam)) {
    return { ok: false, reason: "Invalid expiry" };
  }
  const exp = Number(params.expParam);
  const nowSec = params.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(exp) || exp < nowSec) {
    return { ok: false, reason: "Media URL expired" };
  }

  const expectedSig = await computeMediaSignature(params.secret, params.jobId, params.filename, exp);
  const matches = await timingSafeSecretEqual(params.sigParam, expectedSig);
  if (!matches) {
    return { ok: false, reason: "Invalid signature" };
  }
  return { ok: true };
}
