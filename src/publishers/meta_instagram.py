"""Publisher Instagram Graph API: 1 video vertikal 9:16 sebagai Instagram Reels."""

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

GRAPH_API_BASE = "https://graph.facebook.com"


def publish_instagram_reel(
    payload: PublishJobPayload,
    client: httpx.Client,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> PublishPlatformResult:
    """Publish 1 video (video_1.mp4) sebagai Instagram Reels dan ambil permalink publiknya."""
    if not payload.videos:
        raise MetaApiError("Tidak ada video yang tersedia di R2 untuk dipublish ke Instagram.")

    video = payload.videos[0]
    ver = payload.graph_version or "v25.0"
    ig_user_id = payload.account_id
    token = payload.access_token

    # 1. Buat media container REELS
    create_resp = client.post(
        f"{GRAPH_API_BASE}/{ver}/{ig_user_id}/media",
        data={
            "media_type": "REELS",
            "video_url": video.url,
            "caption": payload.caption,
            "access_token": token,
        },
    )
    create_data = raise_for_meta_response(create_resp, "Instagram buat container Reels")
    creation_id = str(create_data.get("id") or "").strip()
    if not creation_id:
        raise MetaApiError("Instagram tidak mengembalikan creation_id container.")

    # 2. Poll hingga video selesai diproses Meta
    poll_container_until_finished(
        client=client,
        url=f"{GRAPH_API_BASE}/{ver}/{creation_id}",
        params={"fields": "status_code,status", "access_token": token},
        status_field="status_code",
        timeout_seconds=150.0,
        interval_seconds=5.0,
        sleep_fn=sleep_fn,
    )

    # 3. Publish container
    pub_resp = client.post(
        f"{GRAPH_API_BASE}/{ver}/{ig_user_id}/media_publish",
        data={
            "creation_id": creation_id,
            "access_token": token,
        },
    )
    pub_data = raise_for_meta_response(pub_resp, "Instagram media_publish Reels")
    published_id = str(pub_data.get("id") or "").strip()
    if not published_id:
        raise MetaApiError("Instagram tidak mengembalikan media ID setelah publish.")

    # 4. Ambil permalink publik asli
    permalink = f"https://www.instagram.com/p/{published_id}/"
    try:
        link_resp = client.get(
            f"{GRAPH_API_BASE}/{ver}/{published_id}",
            params={"fields": "permalink", "access_token": token},
        )
        link_data = raise_for_meta_response(link_resp, "Instagram ambil permalink")
        fetched_url = str(link_data.get("permalink") or "").strip()
        if fetched_url:
            permalink = fetched_url
    except Exception:
        pass

    return PublishPlatformResult(
        provider="instagram",
        posts=[PublishedPostItem(post_id=published_id, permalink=permalink)],
    )
