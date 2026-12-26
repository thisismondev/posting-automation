"""Unit test untuk modul publisher Meta (Facebook Page, Instagram Reels, Threads Video)."""

from __future__ import annotations

import json
import unittest
from urllib.parse import parse_qs

import httpx

from src.publishers.base import MetaApiError, PublishJobPayload, PublishMediaItem
from src.publishers.meta_facebook import publish_facebook_page_photos
from src.publishers.meta_instagram import publish_instagram_reel
from src.publishers.meta_threads import publish_threads_video


def _sample_payload(provider: str, videos_count: int = 2) -> PublishJobPayload:
    photos = [
        PublishMediaItem(
            name="foto_1.jpg",
            r2_key="jobs/j1/foto_1.jpg",
            content_type="image/jpeg",
            url="https://worker.example/media/j1/foto_1.jpg?exp=9999999999&sig=abc",
        ),
        PublishMediaItem(
            name="foto_2.jpg",
            r2_key="jobs/j1/foto_2.jpg",
            content_type="image/jpeg",
            url="https://worker.example/media/j1/foto_2.jpg?exp=9999999999&sig=def",
        ),
    ]
    all_videos = [
        PublishMediaItem(
            name="video_1.mp4",
            r2_key="jobs/j1/video_1.mp4",
            content_type="video/mp4",
            url="https://worker.example/media/j1/video_1.mp4?exp=9999999999&sig=v1",
        ),
        PublishMediaItem(
            name="video_2.mp4",
            r2_key="jobs/j1/video_2.mp4",
            content_type="video/mp4",
            url="https://worker.example/media/j1/video_2.mp4?exp=9999999999&sig=v2",
        ),
    ]
    return PublishJobPayload(
        publish_job_id="pub-0000-0000-0000-0001",
        render_job_id="ren-0000-0000-0000-0001",
        chat_id="1257385840",
        provider=provider,
        account_id="acc_12345",
        account_name="Test Account",
        access_token="secret_test_token",
        graph_version="v25.0",
        caption="#JagaIndonesia #PostingMisi",
        photos=photos,
        videos=all_videos[:videos_count],
    )


class TestMetaPublishers(unittest.TestCase):
    def test_facebook_publishes_two_photos_in_single_feed_post_and_returns_permalink(self) -> None:
        calls: list[tuple[str, str, dict[str, list[str]]]] = []
        photo_counter = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal photo_counter
            form = parse_qs(request.content.decode("utf-8")) if request.content else {}
            calls.append((request.method, str(request.url), form))

            if request.url.path.endswith("/acc_12345/photos"):
                photo_counter += 1
                self.assertEqual(form.get("published"), ["false"])
                return httpx.Response(200, json={"id": f"fb_photo_{photo_counter}"})

            if request.url.path.endswith("/acc_12345/feed"):
                self.assertEqual(form.get("message"), ["#JagaIndonesia #PostingMisi"])
                self.assertEqual(
                    json.loads(form["attached_media[0]"][0]), {"media_fbid": "fb_photo_1"}
                )
                self.assertEqual(
                    json.loads(form["attached_media[1]"][0]), {"media_fbid": "fb_photo_2"}
                )
                return httpx.Response(200, json={"id": "acc_12345_987654"})

            if request.url.path.endswith("/acc_12345_987654"):
                return httpx.Response(
                    200,
                    json={"permalink_url": "https://www.facebook.com/mypage/posts/987654"},
                )

            return httpx.Response(404, json={"error": {"message": "unexpected route"}})

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            result = publish_facebook_page_photos(_sample_payload("facebook_page"), client)

        self.assertEqual(result.provider, "facebook_page")
        self.assertEqual(len(result.posts), 1)
        self.assertEqual(result.posts[0].post_id, "acc_12345_987654")
        self.assertEqual(
            result.posts[0].permalink, "https://www.facebook.com/mypage/posts/987654"
        )
        self.assertEqual(photo_counter, 2)

    def test_instagram_publishes_video_1_as_reel_polls_until_finished_and_fetches_permalink(
        self,
    ) -> None:
        poll_count = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal poll_count
            form = parse_qs(request.content.decode("utf-8")) if request.content else {}

            if request.method == "POST" and request.url.path.endswith("/acc_12345/media"):
                self.assertEqual(form.get("media_type"), ["REELS"])
                self.assertIn("video_1.mp4", form["video_url"][0])
                return httpx.Response(200, json={"id": "ig_container_1"})

            if request.method == "GET" and request.url.path.endswith("/ig_container_1"):
                poll_count += 1
                status = "IN_PROGRESS" if poll_count == 1 else "FINISHED"
                return httpx.Response(200, json={"status_code": status})

            if request.method == "POST" and request.url.path.endswith("/acc_12345/media_publish"):
                self.assertEqual(form.get("creation_id"), ["ig_container_1"])
                return httpx.Response(200, json={"id": "ig_media_555"})

            if request.method == "GET" and request.url.path.endswith("/ig_media_555"):
                return httpx.Response(
                    200, json={"permalink": "https://www.instagram.com/reel/AbCdEf123/"}
                )

            return httpx.Response(404, json={"error": {"message": "unexpected route"}})

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            result = publish_instagram_reel(
                _sample_payload("instagram"),
                client,
                sleep_fn=lambda _s: None,
            )

        self.assertEqual(poll_count, 2)
        self.assertEqual(result.provider, "instagram")
        self.assertEqual(len(result.posts), 1)
        self.assertEqual(result.posts[0].permalink, "https://www.instagram.com/reel/AbCdEf123/")

    def test_threads_publishes_video_2_or_fallback_and_fetches_permalink(self) -> None:
        poll_count = 0
        seen_video_urls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal poll_count
            form = parse_qs(request.content.decode("utf-8")) if request.content else {}

            if request.method == "POST" and request.url.path.endswith("/acc_12345/threads"):
                self.assertEqual(form.get("media_type"), ["VIDEO"])
                seen_video_urls.append(form["video_url"][0])
                return httpx.Response(200, json={"id": "th_container_1"})

            if request.method == "GET" and request.url.path.endswith("/th_container_1"):
                poll_count += 1
                status = "IN_PROGRESS" if poll_count == 1 else "FINISHED"
                return httpx.Response(200, json={"status": status})

            if request.method == "POST" and request.url.path.endswith("/acc_12345/threads_publish"):
                self.assertEqual(form.get("creation_id"), ["th_container_1"])
                return httpx.Response(200, json={"id": "th_post_777"})

            if request.method == "GET" and request.url.path.endswith("/th_post_777"):
                return httpx.Response(
                    200, json={"permalink": "https://www.threads.net/@raqhib/post/Cxyz777"}
                )

            return httpx.Response(404, json={"error": {"message": "unexpected route"}})

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            res_two = publish_threads_video(
                _sample_payload("threads", videos_count=2),
                client,
                sleep_fn=lambda _s: None,
            )
            poll_count = 0
            res_one = publish_threads_video(
                _sample_payload("threads", videos_count=1),
                client,
                sleep_fn=lambda _s: None,
            )

        self.assertIn("video_2.mp4", seen_video_urls[0])
        self.assertIn("video_1.mp4", seen_video_urls[1])
        self.assertEqual(res_two.posts[0].permalink, "https://www.threads.net/@raqhib/post/Cxyz777")
        self.assertEqual(res_one.posts[0].permalink, "https://www.threads.net/@raqhib/post/Cxyz777")

    def test_instagram_raises_meta_api_error_when_container_fails(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "POST" and request.url.path.endswith("/acc_12345/media"):
                return httpx.Response(200, json={"id": "ig_bad_1"})
            if request.method == "GET" and request.url.path.endswith("/ig_bad_1"):
                return httpx.Response(200, json={"status_code": "ERROR", "status": "Invalid codec"})
            return httpx.Response(404)

        with httpx.Client(transport=httpx.MockTransport(handler)) as client:
            with self.assertRaises(MetaApiError):
                publish_instagram_reel(
                    _sample_payload("instagram"),
                    client,
                    sleep_fn=lambda _s: None,
                )


if __name__ == "__main__":
    unittest.main()
