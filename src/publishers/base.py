"""Tipe dasar, error, dan helper polling container untuk publisher media sosial."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Callable

import httpx


class PublishJobAlreadyClaimedError(Exception):
    """Publish job sudah diklaim oleh worker lain (HTTP 409)."""


class MetaApiError(RuntimeError):
    """Error terstruktur saat memanggil Meta Graph API atau Threads API."""


@dataclass(frozen=True)
class PublishMediaItem:
    name: str
    r2_key: str
    content_type: str
    url: str


@dataclass(frozen=True)
class PublishJobPayload:
    publish_job_id: str
    render_job_id: str
    chat_id: str
    provider: str
    account_id: str
    account_name: str
    access_token: str
    graph_version: str
    caption: str
    photos: list[PublishMediaItem]
    videos: list[PublishMediaItem]
    tiktok_mode: str = "inbox"
    tiktok_privacy_level: str = "SELF_ONLY"


@dataclass(frozen=True)
class PublishedPostItem:
    post_id: str
    permalink: str


@dataclass(frozen=True)
class PublishPlatformResult:
    provider: str
    posts: list[PublishedPostItem]


def extract_meta_error(resp: httpx.Response, context: str) -> str:
    """Ambil pesan error yang jelas dari respons JSON Meta/Threads API."""
    try:
        data = resp.json()
        if isinstance(data, dict):
            err = data.get("error")
            if isinstance(err, dict):
                msg = err.get("error_user_msg") or err.get("message") or str(err)
                code = err.get("code")
                subcode = err.get("error_subcode")
                suffix = f" (code={code}" + (f", subcode={subcode})" if subcode else ")") if code else ""
                return f"{context}: {msg}{suffix}"
            if data.get("error_message"):
                return f"{context}: {data['error_message']}"
    except Exception:
        pass
    body = resp.text.strip()[:300]
    return f"{context}: HTTP {resp.status_code}" + (f" - {body}" if body else "")


def raise_for_meta_response(resp: httpx.Response, context: str) -> dict[str, Any]:
    """Pastikan respons HTTP Meta sukses dan kembalikan dict JSON."""
    if resp.status_code >= 400:
        raise MetaApiError(extract_meta_error(resp, context))
    try:
        data = resp.json()
    except Exception as exc:
        raise MetaApiError(f"{context}: respons bukan JSON valid ({exc})") from exc
    if not isinstance(data, dict):
        raise MetaApiError(f"{context}: format JSON tidak terduga")
    if "error" in data and data["error"]:
        raise MetaApiError(extract_meta_error(resp, context))
    return data


def poll_container_until_finished(
    client: httpx.Client,
    url: str,
    params: dict[str, str],
    status_field: str = "status_code",
    timeout_seconds: float = 150.0,
    interval_seconds: float = 5.0,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """Poll status container video Meta/Threads hingga FINISHED/PUBLISHED."""
    deadline = time.monotonic() + timeout_seconds
    last_status = "UNKNOWN"

    while True:
        resp = client.get(url, params=params)
        data = raise_for_meta_response(resp, "Cek status container media")
        raw_status = str(data.get(status_field) or "").upper()
        if raw_status:
            last_status = raw_status

        if last_status in ("FINISHED", "PUBLISHED"):
            return data

        if last_status in ("ERROR", "EXPIRED"):
            detail = data.get("error_message") or data.get("status") or last_status
            raise MetaApiError(f"Pemrosesan media gagal ({last_status}): {detail}")

        if time.monotonic() >= deadline:
            raise MetaApiError(
                f"Timeout menunggu pemrosesan media selesai (status terakhir: {last_status})."
            )

        sleep_fn(interval_seconds)
