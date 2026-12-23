const DRIVE_URL_PATTERN = /https?:\/\/[^\s<>"']*drive\.google\.com[^\s<>"']*/i;
const BUAT_PREFIX_PATTERN = /^\/(?:buat|generate)(?:@\w+)?\b\s*/i;

export function hasDriveUrl(text: string): boolean {
  return DRIVE_URL_PATTERN.test(text);
}

export function stripBuatPrefix(text: string): string {
  return text.trim().replace(BUAT_PREFIX_PATTERN, "").trim();
}

export function validateDriveUrl(driveUrl: string): string {
  const cleanUrl = driveUrl.trim().replace(/^['"]+|['"]+$/g, "");
  if (!cleanUrl) {
    throw new Error("Link folder Google Drive tidak boleh kosong.");
  }
  const lower = cleanUrl.toLowerCase();
  if (!lower.includes("drive.google.com")) {
    throw new Error("Link yang dimasukkan bukan link Google Drive yang valid.");
  }
  if (lower.includes("/file/d/")) {
    throw new Error(
      "Link yang dimasukkan adalah link file tunggal. Harap gunakan link folder Google Drive.",
    );
  }
  return cleanUrl;
}

export function validateHashtag(hashtag: string): string {
  const cleanHashtag = hashtag.trim().split(/\s+/).filter(Boolean).join(" ");
  if (!cleanHashtag) {
    throw new Error("Hashtag tidak boleh kosong.");
  }
  return cleanHashtag;
}

export function extractDriveUrlAndOptionalHashtag(rawText: string): {
  driveUrl: string;
  hashtag: string | null;
} {
  const text = rawText.trim();
  const match = DRIVE_URL_PATTERN.exec(text);
  if (!match || match.index === undefined) {
    throw new Error(
      "Link folder Google Drive tidak valid. Kirim link seperti:\nhttps://drive.google.com/drive/folders/xxxxx",
    );
  }

  const rawUrl = match[0].replace(/[.,;)]+$/, "");
  const driveUrl = validateDriveUrl(rawUrl);

  const before = text.slice(0, match.index);
  const after = text.slice(match.index + match[0].length);
  const remaining = `${before} ${after}`.trim().split(/\s+/).filter(Boolean).join(" ");

  return {
    driveUrl,
    hashtag: remaining ? validateHashtag(remaining) : null,
  };
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function formatDuration(seconds: number): string {
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    const rem = seconds % 60;
    return `${minutes} menit ${rem.toFixed(1)} detik`;
  }
  return `${seconds.toFixed(1)} detik`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}
