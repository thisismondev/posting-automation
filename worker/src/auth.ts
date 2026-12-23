/**
 * Constant-time secret verification using SHA-256 hashing so secret length is never leaked.
 * Uses Cloudflare Workers' `crypto.subtle.timingSafeEqual` when available, with a
 * constant-time byte XOR fallback for standard Node test runtimes.
 */
export async function timingSafeSecretEqual(
  provided: string | null | undefined,
  expected: string | null | undefined,
): Promise<boolean> {
  if (!provided || !expected) {
    return false;
  }

  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(providedHash, expectedHash);
  }

  const a = new Uint8Array(providedHash);
  const b = new Uint8Array(expectedHash);
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function parseAllowedUserIds(rawValue: string | undefined): Set<string> {
  if (!rawValue || !rawValue.trim()) {
    return new Set();
  }
  const ids = new Set<string>();
  for (const part of rawValue.split(",")) {
    const cleaned = part.trim();
    if (/^\d+$/.test(cleaned)) {
      ids.add(cleaned);
    }
  }
  return ids;
}

export function isUserAuthorized(
  userId: number | string | undefined,
  rawAllowedIds: string | undefined,
): boolean {
  const allowed = parseAllowedUserIds(rawAllowedIds);
  if (allowed.size === 0) {
    return true;
  }
  if (userId === undefined || userId === null) {
    return false;
  }
  return allowed.has(String(userId));
}
