"""Publisher Threads API: 1 video vertikal 9:16 + hashtag."""

from __future__ import annotations

import time
from typing import Callable

import httpx

from src.publishers.base import (
    MetaApiError,
    PublishedPostItem,
    PublishJobPayload,
    PublishPlatformResult,
    poll_container_until_finished,
    raise_for_meta_response,
)

THREADS_API_BASE = "https://graph.threads.net/v1.0"
THREADS_MAX_TEXT_LEN = 500


def publish_threads_video(
    payload: PublishJobPayload,
    client: httpx.Client,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> PublishPlatformResult:
    """Publish 1 video (video_2.mp4, fallback video_1.mp4) ke Threads dan ambil permalink publiknya."""
    if not payload.videos:
        raise MetaApiError("Tidak ada video yang tersedia di R2 untuk dipublish ke Threads.")

    # Gunakan video ke-2 agar berbeda dari Instagram Reels; fallback ke video pertama jika cuma 1
    video = payload.videos[1] if len(payload.videos) >= 2 else payload.videos[0]
    threads_user_id = payload.account_id
    token = payload.access_token
    caption_text = payload.caption.strip()[:THREADS_MAX_TEXT_LEN]

    # 1. Buat media container VIDEO di Threads
    create_resp = client.post(
        f"{THREADS_API_BASE}/{threads_user_id}/threads",
        data={
            "media_type": "VIDEO",
            "video_url": video.url,
            "text": caption_text,
            "access_token": token,
        },
    )
    create_data = raise_for_meta_response(create_resp, "Threads buat container video")
    creation_id = str(create_data.get("id") or "").strip()
    if not creation_id:
        raise MetaApiError("Threads tidak mengembalikan creation_id container.")

    # 2. Poll hingga video selesai diproses Threads
    poll_container_until_finished(
        client=client,
        url=f"{THREADS_API_BASE}/{creation_id}",
        params={"fields": "status,error_message", "access_token": token},
        status_field="status",
        timeout_seconds=150.0,
        interval_seconds=5.0,
        sleep_fn=sleep_fn,
    )

    # 3. Publish container
    pub_resp = client.post(
        f"{THREADS_API_BASE}/{threads_user_id}/threads_publish",
        data={
            "creation_id": creation_id,
            "access_token": token,
        },
    )
    pub_data = raise_for_meta_response(pub_resp, "Threads threads_publish video")
    published_id = str(pub_data.get("id") or "").strip()
    if not published_id:
        raise MetaApiError("Threads tidak mengembalikan post ID setelah publish.")

    # 4. Ambil permalink publik asli
    permalink = f"https://www.threads.net/post/{published_id}"
    try:
        link_resp = client.get(
            f"{THREADS_API_BASE}/{published_id}",
            params={"fields": "permalink", "access_token": token},
        )
        link_data = raise_for_meta_response(link_resp, "Threads ambil permalink")
        fetched_url = str(link_data.get("permalink") or "").strip()
        if fetched_url:
            permalink = fetched_url
    except Exception:
        pass

    return PublishPlatformResult(
        provider="threads",
        posts=[PublishedPostItem(post_id=published_id, permalink=permalink)],
    )
