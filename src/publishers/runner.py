"""Runner eksekusi publish job dari Cloudflare Worker ke platform Meta."""

from __future__ import annotations

import sys
from typing import Any

import httpx

from src.publishers.base import (
    MetaApiError,
    PublishJobAlreadyClaimedError,
    PublishJobPayload,
    PublishMediaItem,
    PublishPlatformResult,
)
from src.publishers.meta_facebook import publish_facebook_page_photos
from src.publishers.meta_instagram import publish_instagram_reel
from src.publishers.meta_threads import publish_threads_video
from src.publishers.tiktok import publish_tiktok_video


def _parse_media_items(raw_list: Any) -> list[PublishMediaItem]:
    if not isinstance(raw_list, list):
        return []
    items: list[PublishMediaItem] = []
    for entry in raw_list:
        if not isinstance(entry, dict):
            continue
        url = str(entry.get("url") or "").strip()
        if not url:
            continue
        items.append(
            PublishMediaItem(
                name=str(entry.get("name") or ""),
                r2_key=str(entry.get("r2_key") or ""),
                content_type=str(entry.get("content_type") or ""),
                url=url,
            )
        )
    return items


def fetch_pending_publish_job_ids(worker_base_url: str, callback_secret: str) -> list[str]:
    """Ambil daftar publish_job_id yang masih berstatus queued saat startup sweep Render."""
    url = f"{worker_base_url.rstrip('/')}/internal/publish-jobs/pending"
    with httpx.Client(timeout=20.0) as client:
        resp = client.get(url, headers={"X-Callback-Secret": callback_secret})
        resp.raise_for_status()
        data = resp.json()
        raw_ids = data.get("publish_job_ids", [])
        if not isinstance(raw_ids, list):
            return []
        return [str(item) for item in raw_ids if isinstance(item, str) and item.strip()]


def fetch_publish_job_payload(
    worker_base_url: str,
    callback_secret: str,
    publish_job_id: str,
) -> PublishJobPayload:
    """Klaim publish job secara atomik dari Cloudflare Worker."""
    url = f"{worker_base_url.rstrip('/')}/internal/publish-jobs/{publish_job_id}"
    with httpx.Client(timeout=30.0) as client:
        resp = client.get(url, headers={"X-Callback-Secret": callback_secret})
        if resp.status_code == 409:
            raise PublishJobAlreadyClaimedError(
                f"Publish job {publish_job_id} sudah diklaim atau selesai."
            )
        resp.raise_for_status()
        data = resp.json()

    media_obj = data.get("media") if isinstance(data.get("media"), dict) else {}
    return PublishJobPayload(
        publish_job_id=str(data["publish_job_id"]),
        render_job_id=str(data["render_job_id"]),
        chat_id=str(data["chat_id"]),
        provider=str(data["provider"]),
        account_id=str(data["account_id"]),
        account_name=str(data.get("account_name") or ""),
        access_token=str(data["access_token"]),
        graph_version=str(data.get("graph_version") or "v25.0"),
        caption=str(data.get("caption") or ""),
        photos=_parse_media_items(media_obj.get("photos")),
        videos=_parse_media_items(media_obj.get("videos")),
        tiktok_mode=str(data.get("tiktok_mode") or "inbox"),
        tiktok_privacy_level=str(data.get("tiktok_privacy_level") or "SELF_ONLY"),
    )


def post_publish_callback(
    worker_base_url: str,
    callback_secret: str,
    payload: dict[str, Any],
) -> None:
    """Laporkan hasil publish ke Cloudflare Worker."""
    url = f"{worker_base_url.rstrip('/')}/internal/publish-callback"
    with httpx.Client(timeout=30.0) as client:
        resp = client.post(
            url,
            headers={"X-Callback-Secret": callback_secret},
            json=payload,
        )
        resp.raise_for_status()


def publish_to_platform(
    payload: PublishJobPayload,
    client: httpx.Client | None = None,
) -> PublishPlatformResult:
    """Dispatch publish ke modul platform sesuai provider."""
    owns_client = client is None
    http_client = client or httpx.Client(timeout=httpx.Timeout(90.0, connect=20.0))
    try:
        if payload.provider == "facebook_page":
            return publish_facebook_page_photos(payload, http_client)
        if payload.provider == "instagram":
            return publish_instagram_reel(payload, http_client)
        if payload.provider == "threads":
            return publish_threads_video(payload, http_client)
        if payload.provider == "tiktok":
            return publish_tiktok_video(payload, http_client)
        raise MetaApiError(f"Provider publish tidak didukung: {payload.provider}")
    finally:
        if owns_client:
            http_client.close()


def run_publish_job_by_id(
    publish_job_id: str,
    worker_base_url: str,
    callback_secret: str,
) -> bool:
    """Jalankan satu publish job penuh dari klaim hingga callback ke Worker."""
    print(f"[publishers] Mengklaim publish job {publish_job_id} dari Worker...", flush=True)
    payload: PublishJobPayload | None = None
    try:
        try:
            payload = fetch_publish_job_payload(worker_base_url, callback_secret, publish_job_id)
        except PublishJobAlreadyClaimedError:
            print(
                f"[publishers] Publish job {publish_job_id} sudah diklaim sebelumnya, dilewati.",
                flush=True,
            )
            return True

        print(
            f"[publishers] Mempublish render job {payload.render_job_id} ke {payload.provider} ({payload.account_name})...",
            flush=True,
        )
        result = publish_to_platform(payload)
        post_ids = [item.post_id for item in result.posts if item.post_id]
        post_urls = [item.permalink for item in result.posts if item.permalink]

        post_publish_callback(
            worker_base_url,
            callback_secret,
            {
                "publish_job_id": payload.publish_job_id,
                "status": "published",
                "remote_post_ids": post_ids,
                "remote_post_urls": post_urls,
            },
        )
        print(
            f"[publishers] Sukses publish {payload.provider}: {', '.join(post_urls)}",
            flush=True,
        )
        return True
    except Exception as exc:
        err_msg = str(exc) or exc.__class__.__name__
        if payload is not None and payload.access_token:
            err_msg = err_msg.replace(payload.access_token, "<redacted-token>")
        print(
            f"[publishers] GAGAL publish job {publish_job_id}: {err_msg}",
            file=sys.stderr,
            flush=True,
        )
        try:
            post_publish_callback(
                worker_base_url,
                callback_secret,
                {
                    "publish_job_id": publish_job_id,
                    "status": "failed",
                    "error_message": err_msg[:1000],
                },
            )
        except Exception as cb_exc:
            print(
                f"[publishers] Peringatan: gagal kirim callback error publish: {cb_exc}",
                file=sys.stderr,
                flush=True,
            )
        return False
