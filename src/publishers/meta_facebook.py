"""Publisher Facebook Page: 2 foto dalam 1 postingan (multi-foto attached_media)."""

from __future__ import annotations

import json

import httpx

from src.publishers.base import (
    MetaApiError,
    PublishedPostItem,
    PublishJobPayload,
    PublishPlatformResult,
    raise_for_meta_response,
)

GRAPH_API_BASE = "https://graph.facebook.com"


def publish_facebook_page_photos(
    payload: PublishJobPayload,
    client: httpx.Client,
) -> PublishPlatformResult:
    """Publish 2 foto dalam 1 postingan Facebook Page menggunakan attached_media."""
    photos = payload.photos[:2]
    if not photos:
        raise MetaApiError("Tidak ada foto yang tersedia di R2 untuk dipublish ke Facebook Page.")

    ver = payload.graph_version or "v25.0"
    page_id = payload.account_id
    token = payload.access_token

    # 1. Upload tiap foto sebagai unpublished untuk mendapatkan media_fbid
    media_fbids: list[str] = []
    for idx, photo in enumerate(photos, start=1):
        resp = client.post(
            f"{GRAPH_API_BASE}/{ver}/{page_id}/photos",
            data={
                "url": photo.url,
                "published": "false",
                "access_token": token,
            },
        )
        data = raise_for_meta_response(resp, f"Facebook upload foto {idx}/{len(photos)}")
        media_id = str(data.get("id") or "").strip()
        if not media_id:
            raise MetaApiError(f"Facebook tidak mengembalikan media_fbid untuk foto {photo.name}.")
        media_fbids.append(media_id)

    # 2. Publish 1 feed post yang menggabungkan kedua foto lewat attached_media
    feed_form: dict[str, str] = {
        "message": payload.caption,
        "access_token": token,
    }
    for idx, fbid in enumerate(media_fbids):
        feed_form[f"attached_media[{idx}]"] = json.dumps({"media_fbid": fbid})

    feed_resp = client.post(
        f"{GRAPH_API_BASE}/{ver}/{page_id}/feed",
        data=feed_form,
    )
    feed_data = raise_for_meta_response(feed_resp, "Facebook publish multi-foto")
    post_id = str(feed_data.get("id") or "").strip()
    if not post_id:
        raise MetaApiError("Facebook tidak mengembalikan post_id setelah publish.")

    # 3. Ambil permalink publik asli
    permalink = f"https://www.facebook.com/{post_id}"
    try:
        link_resp = client.get(
            f"{GRAPH_API_BASE}/{ver}/{post_id}",
            params={"fields": "permalink_url", "access_token": token},
        )
        link_data = raise_for_meta_response(link_resp, "Facebook ambil permalink")
        fetched_url = str(link_data.get("permalink_url") or "").strip()
        if fetched_url:
            permalink = fetched_url
    except Exception:
        pass

    return PublishPlatformResult(
        provider="facebook_page",
        posts=[PublishedPostItem(post_id=post_id, permalink=permalink)],
    )
