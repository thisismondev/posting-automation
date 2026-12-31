"""Publisher TikTok Content Posting API v2 (Mode Inbox Draft & Direct Post via FILE_UPLOAD)."""

from __future__ import annotations

import os
import tempfile
import time
from pathlib import Path
from typing import Any, Callable

import httpx

from src.publishers.base import (
    MetaApiError,
    PublishedPostItem,
    PublishJobPayload,
    PublishPlatformResult,
)

TIKTOK_API_BASE = "https://open.tiktokapis.com"
DOWNLOAD_CHUNK_BYTES = 256 * 1024
SINGLE_CHUNK_MAX_BYTES = 64 * 1024 * 1024
MULTI_CHUNK_BYTES = 10 * 1024 * 1024
TIKTOK_CAPTION_MAX_LEN = 2200


def _extract_tiktok_error(resp: httpx.Response, context: str) -> str:
    try:
        data = resp.json()
        if isinstance(data, dict):
            err = data.get("error")
            if isinstance(err, dict):
                code = str(err.get("code") or "").strip()
                msg = str(err.get("message") or "").strip()
                if code == "unaudited_client_can_only_post_to_private_accounts":
                    return (
                        f"{context}: TikTok Direct Post belum lolos audit sehingga hanya bisa posting "
                        "ke akun TikTok Private (SELF_ONLY). Gunakan TIKTOK_POST_MODE=inbox untuk akun Publik "
                        "atau ajukan Direct Post Audit di TikTok Developer Portal."
                    )
                if code or msg:
                    return f"{context}: {msg or code}" + (f" ({code})" if code and msg else "")
    except Exception:
        pass
    body = resp.text.strip()[:300]
    return f"{context}: HTTP {resp.status_code}" + (f" - {body}" if body else "")


def _raise_for_tiktok_response(resp: httpx.Response, context: str) -> dict[str, Any]:
    if resp.status_code >= 400:
        raise MetaApiError(_extract_tiktok_error(resp, context))
    try:
        body = resp.json()
    except Exception as exc:
        raise MetaApiError(f"{context}: respons TikTok bukan JSON valid ({exc})") from exc
    if not isinstance(body, dict):
        raise MetaApiError(f"{context}: format JSON TikTok tidak terduga")

    err = body.get("error")
    if isinstance(err, dict):
        err_code = str(err.get("code") or "").strip().lower()
        if err_code and err_code != "ok":
            raise MetaApiError(_extract_tiktok_error(resp, context))

    data = body.get("data")
    return data if isinstance(data, dict) else {}


def _download_video_to_temp(client: httpx.Client, video_url: str) -> Path:
    fd, raw_path = tempfile.mkstemp(prefix="tiktok_upload_", suffix=".mp4")
    os.close(fd)
    temp_path = Path(raw_path)
    try:
        with client.stream("GET", video_url, follow_redirects=True) as resp:
            if resp.status_code >= 400:
                raise MetaApiError(
                    f"Gagal mengunduh video dari R2 untuk TikTok (HTTP {resp.status_code})."
                )
            with open(temp_path, "wb") as fh:
                for chunk in resp.iter_bytes(chunk_size=DOWNLOAD_CHUNK_BYTES):
                    if chunk:
                        fh.write(chunk)
        if temp_path.stat().st_size <= 0:
            raise MetaApiError("File video yang diunduh dari R2 kosong (0 bytes).")
        return temp_path
    except Exception:
        temp_path.unlink(missing_ok=True)
        raise


def _compute_chunk_plan(video_size: int) -> tuple[int, int]:
    """Hitung (chunk_size, total_chunk_count) sesuai aturan resmi TikTok FILE_UPLOAD."""
    if video_size <= SINGLE_CHUNK_MAX_BYTES:
        return video_size, 1
    chunk_size = MULTI_CHUNK_BYTES
    total_chunks = max(1, video_size // chunk_size)
    return chunk_size, total_chunks


def _upload_video_chunks(
    client: httpx.Client,
    upload_url: str,
    video_path: Path,
    video_size: int,
    chunk_size: int,
    total_chunk_count: int,
) -> None:
    with open(video_path, "rb") as fh:
        for idx in range(total_chunk_count):
            start = idx * chunk_size
            if idx == total_chunk_count - 1:
                bytes_to_read = video_size - start
            else:
                bytes_to_read = chunk_size
            chunk_bytes = fh.read(bytes_to_read)
            if not chunk_bytes:
                raise MetaApiError(f"Chunk video #{idx + 1} kosong saat upload ke TikTok.")
            end = start + len(chunk_bytes) - 1
            headers = {
                "Content-Type": "video/mp4",
                "Content-Length": str(len(chunk_bytes)),
                "Content-Range": f"bytes {start}-{end}/{video_size}",
            }
            resp = client.put(upload_url, headers=headers, content=chunk_bytes)
            if resp.status_code not in (200, 201, 206):
                raise MetaApiError(
                    f"Upload video TikTok gagal pada chunk {idx + 1}/{total_chunk_count} "
                    f"(HTTP {resp.status_code}): {resp.text.strip()[:250]}"
                )


def _poll_tiktok_publish_status(
    client: httpx.Client,
    access_token: str,
    publish_id: str,
    mode: str,
    timeout_seconds: float = 180.0,
    interval_seconds: float = 4.0,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout_seconds
    last_status = "PROCESSING_UPLOAD"
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json; charset=UTF-8",
    }
    url = f"{TIKTOK_API_BASE}/v2/post/publish/status/fetch/"
    done_statuses = (
        {"SEND_TO_USER_INBOX", "PUBLISH_COMPLETE"}
        if mode == "inbox"
        else {"PUBLISH_COMPLETE"}
    )

    while True:
        resp = client.post(url, headers=headers, json={"publish_id": publish_id})
        data = _raise_for_tiktok_response(resp, "Cek status publish TikTok")
        raw_status = str(data.get("status") or "").strip().upper()
        if raw_status:
            last_status = raw_status

        if last_status in done_statuses:
            return data

        if last_status == "FAILED":
            reason = str(data.get("fail_reason") or "unknown").strip()
            raise MetaApiError(f"Pemrosesan video TikTok gagal (FAILED): {reason}")

        if time.monotonic() >= deadline:
            raise MetaApiError(
                f"Timeout menunggu status publish TikTok selesai (status terakhir: {last_status})."
            )

        sleep_fn(interval_seconds)


def publish_tiktok_video(
    payload: PublishJobPayload,
    client: httpx.Client,
    *,
    poll_timeout_seconds: float = 180.0,
    poll_interval_seconds: float = 4.0,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> PublishPlatformResult:
    """Publish 1 video (video_1.mp4) ke TikTok (Mode Inbox Draft atau Direct Post via FILE_UPLOAD)."""
    if not payload.videos:
        raise MetaApiError("Tidak ada video hasil render untuk dipublish ke TikTok.")

    video_item = payload.videos[0]
    mode = (payload.tiktok_mode or "inbox").strip().lower()
    if mode not in ("inbox", "direct"):
        mode = "inbox"

    auth_headers = {
        "Authorization": f"Bearer {payload.access_token}",
        "Content-Type": "application/json; charset=UTF-8",
    }

    temp_video = _download_video_to_temp(client, video_item.url)
    try:
        video_size = temp_video.stat().st_size
        chunk_size, total_chunk_count = _compute_chunk_plan(video_size)
        source_info = {
            "source": "FILE_UPLOAD",
            "video_size": video_size,
            "chunk_size": chunk_size,
            "total_chunk_count": total_chunk_count,
        }

        if mode == "direct":
            # 1. Query Creator Info (wajib sesuai panduan Direct Post TikTok)
            creator_resp = client.post(
                f"{TIKTOK_API_BASE}/v2/post/publish/creator_info/query/",
                headers=auth_headers,
                json={},
            )
            creator_data = _raise_for_tiktok_response(
                creator_resp, "Membaca creator_info TikTok"
            )
            privacy_options = creator_data.get("privacy_level_options")
            desired_privacy = (payload.tiktok_privacy_level or "SELF_ONLY").strip().upper()
            if isinstance(privacy_options, list) and privacy_options:
                allowed = [str(opt).upper() for opt in privacy_options]
                privacy_level = (
                    desired_privacy
                    if desired_privacy in allowed
                    else ("SELF_ONLY" if "SELF_ONLY" in allowed else allowed[0])
                )
            else:
                privacy_level = desired_privacy

            init_url = f"{TIKTOK_API_BASE}/v2/post/publish/video/init/"
            init_body: dict[str, Any] = {
                "post_info": {
                    "title": payload.caption[:TIKTOK_CAPTION_MAX_LEN],
                    "privacy_level": privacy_level,
                    "disable_duet": False,
                    "disable_comment": False,
                    "disable_stitch": False,
                },
                "source_info": source_info,
            }
        else:
            init_url = f"{TIKTOK_API_BASE}/v2/post/publish/inbox/video/init/"
            init_body = {"source_info": source_info}

        init_resp = client.post(init_url, headers=auth_headers, json=init_body)
        init_data = _raise_for_tiktok_response(init_resp, "Inisialisasi upload video TikTok")

        publish_id = str(init_data.get("publish_id") or "").strip()
        upload_url = str(init_data.get("upload_url") or "").strip()
        if not publish_id or not upload_url:
            raise MetaApiError("TikTok tidak mengembalikan publish_id atau upload_url.")

        _upload_video_chunks(
            client,
            upload_url,
            temp_video,
            video_size,
            chunk_size,
            total_chunk_count,
        )

        status_data = _poll_tiktok_publish_status(
            client,
            payload.access_token,
            publish_id,
            mode=mode,
            timeout_seconds=poll_timeout_seconds,
            interval_seconds=poll_interval_seconds,
            sleep_fn=sleep_fn,
        )

        permalink = ""
        public_ids = status_data.get("publicaly_available_post_id")
        if mode == "direct" and isinstance(public_ids, list) and public_ids:
            public_post_id = str(public_ids[0]).strip()
            if public_post_id:
                handle = payload.account_name.strip()
                if handle.startswith("@") and len(handle) > 1:
                    permalink = f"https://www.tiktok.com/{handle}/video/{public_post_id}"
                else:
                    permalink = f"https://www.tiktok.com/video/{public_post_id}"
                return PublishPlatformResult(
                    provider="tiktok",
                    posts=[PublishedPostItem(post_id=public_post_id, permalink=permalink)],
                )

        return PublishPlatformResult(
            provider="tiktok",
            posts=[PublishedPostItem(post_id=publish_id, permalink=permalink)],
        )
    finally:
        temp_video.unlink(missing_ok=True)
