"""Unit test untuk TikTok Content Posting API v2 publisher (Inbox Draft & Direct Post)."""

from __future__ import annotations

import json
import unittest

import httpx

from src.publishers.base import MetaApiError, PublishJobPayload, PublishMediaItem
from src.publishers.tiktok import publish_tiktok_video


def _make_payload(
    *,
    mode: str = "inbox",
    privacy_level: str = "SELF_ONLY",
    account_name: str = "@postingmisi",
) -> PublishJobPayload:
    return PublishJobPayload(
        publish_job_id="pub-tt-1",
        render_job_id="render-tt-1",
        chat_id="1257385840",
        provider="tiktok",
        account_id="open_id_123",
        account_name=account_name,
        access_token="tt-access-token",
        graph_version="v25.0",
        caption="#PostingMisi #TikTok",
        photos=[],
        videos=[
            PublishMediaItem(
                name="video_1.mp4",
                r2_key="jobs/render-tt-1/video_1.mp4",
                content_type="video/mp4",
                url="https://worker.example/media/render-tt-1/video_1.mp4?exp=99&sig=abc",
            )
        ],
        tiktok_mode=mode,
        tiktok_privacy_level=privacy_level,
    )


class TestTikTokPublisher(unittest.TestCase):
    def test_inbox_mode_uploads_video_via_file_upload_and_polls_until_sent_to_inbox(self) -> None:
        video_bytes = b"\x00\x00\x00\x18ftypmp42" + b"X" * 4096
        seen_calls: list[tuple[str, str, dict[str, str]]] = []
        poll_count = [0]

        def handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            seen_calls.append((request.method, url, dict(request.headers)))
            if url.startswith("https://worker.example/media/"):
                return httpx.Response(200, content=video_bytes, headers={"Content-Type": "video/mp4"})
            if url == "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/":
                body = json.loads(request.content.decode("utf-8"))
                self.assertEqual(body["source_info"]["source"], "FILE_UPLOAD")
                self.assertEqual(body["source_info"]["video_size"], len(video_bytes))
                self.assertEqual(body["source_info"]["total_chunk_count"], 1)
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "publish_id": "v_inbox_001",
                            "upload_url": "https://open-upload.tiktokapis.com/upload/?token=abc",
                        },
                        "error": {"code": "ok", "message": ""},
                    },
                )
            if url == "https://open-upload.tiktokapis.com/upload/?token=abc":
                self.assertEqual(request.method, "PUT")
                self.assertEqual(
                    request.headers.get("content-range"),
                    f"bytes 0-{len(video_bytes) - 1}/{len(video_bytes)}",
                )
                self.assertEqual(request.content, video_bytes)
                return httpx.Response(201, content=b"")
            if url == "https://open.tiktokapis.com/v2/post/publish/status/fetch/":
                poll_count[0] += 1
                status = "PROCESSING_UPLOAD" if poll_count[0] == 1 else "SEND_TO_USER_INBOX"
                return httpx.Response(
                    200,
                    json={"data": {"status": status}, "error": {"code": "ok", "message": ""}},
                )
            return httpx.Response(404, json={"error": {"code": "not_found", "message": url}})

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            result = publish_tiktok_video(
                _make_payload(mode="inbox"),
                client,
                poll_interval_seconds=0.0,
                sleep_fn=lambda _s: None,
            )

        self.assertEqual(result.provider, "tiktok")
        self.assertEqual(len(result.posts), 1)
        self.assertEqual(result.posts[0].post_id, "v_inbox_001")
        self.assertEqual(result.posts[0].permalink, "")
        self.assertEqual(poll_count[0], 2)

    def test_direct_mode_queries_creator_info_publishes_and_builds_permalink(self) -> None:
        video_bytes = b"0123456789" * 200
        seen_init_body: dict[str, object] = {}

        def handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if url.startswith("https://worker.example/media/"):
                return httpx.Response(200, content=video_bytes)
            if url == "https://open.tiktokapis.com/v2/post/publish/creator_info/query/":
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "creator_username": "postingmisi",
                            "privacy_level_options": ["PUBLIC_TO_EVERYONE", "SELF_ONLY"],
                        },
                        "error": {"code": "ok", "message": ""},
                    },
                )
            if url == "https://open.tiktokapis.com/v2/post/publish/video/init/":
                seen_init_body.update(json.loads(request.content.decode("utf-8")))
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "publish_id": "v_pub_999",
                            "upload_url": "https://open-upload.tiktokapis.com/upload/?token=direct",
                        },
                        "error": {"code": "ok", "message": ""},
                    },
                )
            if url.startswith("https://open-upload.tiktokapis.com/upload/"):
                return httpx.Response(201, content=b"")
            if url == "https://open.tiktokapis.com/v2/post/publish/status/fetch/":
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "status": "PUBLISH_COMPLETE",
                            "publicaly_available_post_id": [7399123456789012345],
                        },
                        "error": {"code": "ok", "message": ""},
                    },
                )
            return httpx.Response(404)

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            result = publish_tiktok_video(
                _make_payload(mode="direct", privacy_level="PUBLIC_TO_EVERYONE"),
                client,
                poll_interval_seconds=0.0,
                sleep_fn=lambda _s: None,
            )

        self.assertEqual(seen_init_body["post_info"]["privacy_level"], "PUBLIC_TO_EVERYONE")
        self.assertEqual(seen_init_body["post_info"]["title"], "#PostingMisi #TikTok")
        self.assertEqual(result.posts[0].post_id, "7399123456789012345")
        self.assertEqual(
            result.posts[0].permalink,
            "https://www.tiktok.com/@postingmisi/video/7399123456789012345",
        )

    def test_direct_mode_surfaces_friendly_unaudited_private_account_error(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if url.startswith("https://worker.example/media/"):
                return httpx.Response(200, content=b"video-data")
            if url == "https://open.tiktokapis.com/v2/post/publish/creator_info/query/":
                return httpx.Response(
                    200,
                    json={
                        "data": {"privacy_level_options": ["SELF_ONLY"]},
                        "error": {"code": "ok", "message": ""},
                    },
                )
            if url == "https://open.tiktokapis.com/v2/post/publish/video/init/":
                return httpx.Response(
                    403,
                    json={
                        "error": {
                            "code": "unaudited_client_can_only_post_to_private_accounts",
                            "message": "Unaudited client can only post to private accounts.",
                        }
                    },
                )
            return httpx.Response(404)

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            with self.assertRaises(MetaApiError) as ctx:
                publish_tiktok_video(
                    _make_payload(mode="direct", privacy_level="SELF_ONLY"),
                    client,
                    poll_interval_seconds=0.0,
                    sleep_fn=lambda _s: None,
                )

        self.assertIn("TIKTOK_POST_MODE=inbox", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
