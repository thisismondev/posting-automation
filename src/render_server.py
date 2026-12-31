"""HTTP server ringan untuk mesin render FFmpeg di Render (Free Web Service)."""

from __future__ import annotations

import hmac
import html
import json
import os
import queue
import re
import signal
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

import httpx

from src.config import configure_console, list_audio_files
from src.job_runner import fetch_pending_job_ids, notify_renderer_ready, run_job_by_id
from src.publishers import fetch_pending_publish_job_ids, run_publish_job_by_id

JOB_ID_PATTERN = re.compile(r"^[0-9a-fA-F-]{16,64}$")
OAUTH_LOG_QUERY_PATTERN = re.compile(r"(/oauth/[^\s?]+)\?[^\s\"']+")
OAUTH_PROXY_GET_PATHS = frozenset(
    {
        "/",
        "/privacy",
        "/privacy-policy",
        "/terms",
        "/terms-of-service",
        "/data-deletion",
        "/oauth/meta/callback",
        "/oauth/threads/callback",
        "/oauth/tiktok/callback",
        "/oauth/meta/deauthorize",
        "/oauth/meta/data-deletion",
    }
)
OAUTH_PROXY_POST_PATHS = frozenset(
    {
        "/oauth/meta/deauthorize",
        "/oauth/meta/data-deletion",
    }
)
OAUTH_PROXY_TIMEOUT_SECONDS = 25.0
MAX_BODY_BYTES = 16 * 1024
SHUTDOWN_WAIT_SECONDS = 20.0


def _redact_request_path(raw_path: str) -> str:
    """Sembunyikan query string (?code=...&state=...) pada endpoint /oauth/* di log server."""
    path_only, sep, _query = raw_path.partition("?")
    if sep and path_only.startswith("/oauth/"):
        return f"{path_only}?<redacted>"
    return raw_path


def _oauth_proxy_error_html(detail: str) -> bytes:
    safe_detail = html.escape(detail[:300])
    doc = f"""<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Proxy OAuth Sementara Gagal</title>
  <style>
    body {{ font-family: system-ui, -apple-system, sans-serif; max-width: 540px; margin: 48px auto; padding: 0 20px; color: #111; line-height: 1.5; }}
    .card {{ border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; background: #fff; box-shadow: 0 2px 10px rgba(0,0,0,0.04); }}
    h1 {{ font-size: 20px; margin-top: 0; }}
    code {{ background: #f3f4f6; padding: 2px 6px; border-radius: 4px; word-break: break-all; }}
  </style>
</head>
<body>
  <div class="card">
    <h1>Gagal Meneruskan Callback OAuth</h1>
    <p>Mesin proxy Render belum bisa menghubungi server bot Cloudflare Worker.</p>
    <p><b>Cara cepat (cadangan):</b> Salin (<i>copy</i>) seluruh URL di address bar browser ini lalu tempel (<i>paste</i>) langsung ke chat bot Telegram <b>Posting Misi</b>.</p>
    <p><code>{safe_detail}</code></p>
  </div>
</body>
</html>"""
    return doc.encode("utf-8")


def _get_memory_rss_mb() -> float | None:
    """Baca pemakaian RAM RSS proses di Linux (/proc/self/status) untuk pantau batas 512 MB Render."""
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        return round(int(parts[1]) / 1024.0, 1)
    except OSError:
        return None
    return None


def _secret_matches(provided: str | None, expected: str) -> bool:
    if not provided or not expected:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


class RenderJobManager:
    """Antrean job single-worker agar maksimal 1 proses FFmpeg/publish aktif di 512 MB RAM."""

    def __init__(
        self,
        job_executor: Callable[[str], bool],
        publish_executor: Callable[[str], bool] | None = None,
    ) -> None:
        self._executor = job_executor
        self._publish_executor = publish_executor
        self._queue: queue.Queue[tuple[str, str] | None] = queue.Queue()
        self._lock = threading.Lock()
        self._tracked_keys: set[str] = set()
        self._current_task_key: str | None = None
        self._stop_event = threading.Event()
        self._cancel_event = threading.Event()
        self._shutting_down = False
        self._worker_thread = threading.Thread(
            target=self._worker_loop,
            name="render-worker",
            daemon=True,
        )
        self._worker_thread.start()

    @property
    def cancel_event(self) -> threading.Event:
        return self._cancel_event

    @property
    def is_shutting_down(self) -> bool:
        with self._lock:
            return self._shutting_down

    def begin_shutdown(self) -> None:
        """Tandai server akan berhenti (SIGTERM) & beri sinyal cancel ke job aktif."""
        with self._lock:
            self._shutting_down = True
        self._cancel_event.set()
        self._stop_event.set()

    def _enqueue_task(self, kind: str, target_id: str) -> tuple[bool, int]:
        task_key = f"{kind}:{target_id}"
        with self._lock:
            if self._shutting_down:
                return False, -1
            if task_key in self._tracked_keys:
                pos = self._queue.qsize()
                return False, pos
            self._tracked_keys.add(task_key)
            position = self._queue.qsize() + (1 if self._current_task_key is not None else 0)
            self._queue.put((kind, target_id))
            return True, position

    def enqueue(self, job_id: str) -> tuple[bool, int]:
        """Masukkan render job_id ke antrean. Return (newly_added, queue_position)."""
        return self._enqueue_task("render", job_id)

    def enqueue_publish(self, publish_job_id: str) -> tuple[bool, int]:
        """Masukkan publish_job_id ke antrean. Return (newly_added, queue_position)."""
        return self._enqueue_task("publish", publish_job_id)

    def status(self) -> dict[str, Any]:
        with self._lock:
            return {
                "busy": self._current_task_key is not None,
                "queue_size": self._queue.qsize(),
                "shutting_down": self._shutting_down,
                "memory_rss_mb": _get_memory_rss_mb(),
            }

    def shutdown(self, timeout: float = SHUTDOWN_WAIT_SECONDS) -> None:
        self.begin_shutdown()
        self._queue.put(None)
        self._worker_thread.join(timeout=timeout)

    def _worker_loop(self) -> None:
        while not self._stop_event.is_set():
            item = self._queue.get()
            if item is None:
                self._queue.task_done()
                break

            kind, target_id = item
            task_key = f"{kind}:{target_id}"
            with self._lock:
                self._current_task_key = task_key

            try:
                if kind == "publish":
                    if self._publish_executor is not None:
                        self._publish_executor(target_id)
                else:
                    self._executor(target_id)
            except Exception as exc:
                print(
                    f"[render_server] Unhandled error on {kind} {target_id}: {exc}",
                    file=sys.stderr,
                    flush=True,
                )
            finally:
                with self._lock:
                    self._current_task_key = None
                    self._tracked_keys.discard(task_key)
                self._queue.task_done()


def build_handler_class(
    manager: RenderJobManager,
    callback_secret: str,
    worker_base_url: str | None = None,
) -> type[BaseHTTPRequestHandler]:
    normalized_worker_url = worker_base_url.rstrip("/") if worker_base_url else None

    class RenderRequestHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            safe_path = _redact_request_path(self.path)
            safe_detail = OAUTH_LOG_QUERY_PATTERN.sub(r"\1?<redacted>", format % args)
            print(f"[render_server] {self.command} {safe_path} -> {safe_detail}", flush=True)

        def _send_bytes(self, status: int, content_type: str, raw: bytes) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self._send_bytes(status, "application/json; charset=utf-8", raw)

        def _proxy_oauth_to_worker(self, method: str, body: bytes | None = None) -> None:
            if not normalized_worker_url:
                self._send_bytes(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "text/html; charset=utf-8",
                    _oauth_proxy_error_html("WORKER_BASE_URL belum dikonfigurasi pada Render."),
                )
                return

            target_url = f"{normalized_worker_url}{self.path}"
            headers: dict[str, str] = {
                "X-Callback-Secret": callback_secret,
                "X-OAuth-Proxy": "render",
            }
            if body is not None:
                incoming_ct = self.headers.get("Content-Type")
                if incoming_ct:
                    headers["Content-Type"] = incoming_ct

            try:
                with httpx.Client(
                    timeout=OAUTH_PROXY_TIMEOUT_SECONDS,
                    follow_redirects=False,
                    trust_env=False,
                ) as client:
                    resp = client.request(method, target_url, headers=headers, content=body)
                content_type = resp.headers.get("content-type", "text/html; charset=utf-8")
                self._send_bytes(resp.status_code, content_type, resp.content)
            except Exception as exc:
                self._send_bytes(
                    HTTPStatus.BAD_GATEWAY,
                    "text/html; charset=utf-8",
                    _oauth_proxy_error_html(str(exc)),
                )

        def _is_authorized(self) -> bool:
            provided = self.headers.get("X-Callback-Secret")
            return _secret_matches(provided, callback_secret)

        def do_HEAD(self) -> None:
            path = self.path.split("?", 1)[0]
            if path in OAUTH_PROXY_GET_PATHS:
                self._proxy_oauth_to_worker("HEAD")
                return
            self._send_bytes(HTTPStatus.NOT_FOUND, "application/json; charset=utf-8", b"")

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path in OAUTH_PROXY_GET_PATHS:
                self._proxy_oauth_to_worker("GET")
                return

            if path == "/health":
                st = manager.status()
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "service": "posting-misi-renderer",
                        "busy": st["busy"],
                        "queue_size": st["queue_size"],
                        "shutting_down": st["shutting_down"],
                        "memory_rss_mb": st["memory_rss_mb"],
                    },
                )
                return

            if path == "/audio":
                if not self._is_authorized():
                    self._send_json(HTTPStatus.UNAUTHORIZED, {"ok": False, "error": "Unauthorized"})
                    return
                files = [
                    {"name": audio_path.name, "size": audio_path.stat().st_size}
                    for audio_path in list_audio_files()
                ]
                self._send_json(HTTPStatus.OK, {"ok": True, "files": files})
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            if path in OAUTH_PROXY_POST_PATHS:
                try:
                    content_length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid Content-Length"})
                    return
                if content_length < 0 or content_length > MAX_BODY_BYTES:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid body size"})
                    return
                raw_body = self.rfile.read(content_length) if content_length > 0 else b""
                self._proxy_oauth_to_worker("POST", raw_body)
                return

            if path not in ("/render", "/publish"):
                self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})
                return

            if not self._is_authorized():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"ok": False, "error": "Unauthorized"})
                return

            if manager.is_shutting_down:
                try:
                    pending_len = int(self.headers.get("Content-Length", "0"))
                    if 0 < pending_len <= MAX_BODY_BYTES:
                        self.rfile.read(pending_len)
                except Exception:
                    pass
                self.close_connection = True
                self._send_json(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    {"ok": False, "error": "Renderer is shutting down"},
                )
                return

            try:
                content_length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid Content-Length"})
                return

            if content_length <= 0 or content_length > MAX_BODY_BYTES:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid body size"})
                return

            raw_body = self.rfile.read(content_length)
            try:
                data = json.loads(raw_body.decode("utf-8"))
            except Exception:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid JSON payload"})
                return

            if path == "/publish":
                publish_job_id = data.get("publish_job_id") if isinstance(data, dict) else None
                if not isinstance(publish_job_id, str) or not JOB_ID_PATTERN.match(
                    publish_job_id.strip()
                ):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid publish_job_id"}
                    )
                    return

                clean_publish_id = publish_job_id.strip()
                added, queue_position = manager.enqueue_publish(clean_publish_id)
                self._send_json(
                    HTTPStatus.ACCEPTED,
                    {
                        "ok": True,
                        "publish_job_id": clean_publish_id,
                        "queued": added,
                        "queue_position": queue_position,
                    },
                )
                return

            job_id = data.get("job_id") if isinstance(data, dict) else None
            if not isinstance(job_id, str) or not JOB_ID_PATTERN.match(job_id.strip()):
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid job_id"})
                return

            clean_job_id = job_id.strip()
            added, queue_position = manager.enqueue(clean_job_id)
            self._send_json(
                HTTPStatus.ACCEPTED,
                {
                    "ok": True,
                    "job_id": clean_job_id,
                    "queued": added,
                    "queue_position": queue_position,
                },
            )

    return RenderRequestHandler


def create_server(
    host: str,
    port: int,
    callback_secret: str,
    job_executor: Callable[[str], bool],
    publish_executor: Callable[[str], bool] | None = None,
    worker_base_url: str | None = None,
) -> tuple[ThreadingHTTPServer, RenderJobManager]:
    manager = RenderJobManager(job_executor, publish_executor=publish_executor)
    handler_cls = build_handler_class(
        manager,
        callback_secret,
        worker_base_url=worker_base_url,
    )
    server = ThreadingHTTPServer((host, port), handler_cls)
    return server, manager


def _startup_sync(
    manager: RenderJobManager,
    worker_base_url: str,
    callback_secret: str,
) -> None:
    """Beritahu Worker bahwa Render sudah bangun & tarik job queued yang mungkin tercecer."""
    for attempt in range(1, 4):
        try:
            promoted = notify_renderer_ready(worker_base_url, callback_secret)
            print(
                f"[render_server] Startup ready callback terkirim (sesi dipromosikan: {promoted}).",
                flush=True,
            )
            break
        except Exception as exc:
            print(
                f"[render_server] Percobaan {attempt}/3 gagal kirim renderer-ready: {exc}",
                file=sys.stderr,
                flush=True,
            )
            time.sleep(2.0 * attempt)

    try:
        pending_ids = fetch_pending_job_ids(worker_base_url, callback_secret)
        if pending_ids:
            print(
                f"[render_server] Startup sweep menemukan {len(pending_ids)} job queued.",
                flush=True,
            )
            for job_id in pending_ids:
                manager.enqueue(job_id)
    except Exception as exc:
        print(
            f"[render_server] Peringatan: startup sweep gagal membaca job queued: {exc}",
            file=sys.stderr,
            flush=True,
        )

    try:
        pending_pub_ids = fetch_pending_publish_job_ids(worker_base_url, callback_secret)
        if pending_pub_ids:
            print(
                f"[render_server] Startup sweep menemukan {len(pending_pub_ids)} publish job queued.",
                flush=True,
            )
            for pub_id in pending_pub_ids:
                manager.enqueue_publish(pub_id)
    except Exception as exc:
        print(
            f"[render_server] Peringatan: startup sweep gagal membaca publish job queued: {exc}",
            file=sys.stderr,
            flush=True,
        )


def normalize_worker_base_url(raw_url: str) -> str:
    """Pastikan WORKER_BASE_URL bersih dan selalu diawali http:// atau https://."""
    cleaned = raw_url.strip().strip('"').strip("'").rstrip("/")
    if not cleaned:
        raise RuntimeError("Environment variable wajib 'WORKER_BASE_URL' belum diatur.")
    if not cleaned.lower().startswith(("http://", "https://")):
        cleaned = f"https://{cleaned}"
    return cleaned


def _require_env(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise RuntimeError(f"Environment variable wajib '{name}' belum diatur.")
    return value


def main() -> int:
    configure_console()

    bot_token = _require_env("TELEGRAM_BOT_TOKEN")
    worker_base_url = normalize_worker_base_url(_require_env("WORKER_BASE_URL"))
    callback_secret = _require_env("WORKER_CALLBACK_SECRET")

    port_raw = os.getenv("PORT", "10000").strip()
    port = int(port_raw) if port_raw.isdigit() else 10000
    host = "0.0.0.0"

    cancel_holder: list[threading.Event] = []

    def executor(job_id: str) -> bool:
        return run_job_by_id(
            job_id=job_id,
            bot_token=bot_token,
            worker_base_url=worker_base_url,
            callback_secret=callback_secret,
            cancel_event=cancel_holder[0] if cancel_holder else None,
        )

    def publish_executor(publish_job_id: str) -> bool:
        return run_publish_job_by_id(
            publish_job_id=publish_job_id,
            worker_base_url=worker_base_url,
            callback_secret=callback_secret,
        )

    server, manager = create_server(
        host,
        port,
        callback_secret,
        executor,
        publish_executor=publish_executor,
        worker_base_url=worker_base_url,
    )
    cancel_holder.append(manager.cancel_event)

    def _handle_signal(_signum: int, _frame: Any) -> None:
        print(
            "[render_server] Menerima sinyal berhenti (SIGTERM), membatalkan job aktif & menutup server...",
            flush=True,
        )
        manager.begin_shutdown()
        threading.Thread(target=server.shutdown, daemon=True).start()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _handle_signal)
        except Exception:
            pass

    threading.Thread(
        target=_startup_sync,
        args=(manager, worker_base_url, callback_secret),
        name="render-startup-sync",
        daemon=True,
    ).start()

    print(f"[render_server] Mendengarkan di http://{host}:{port}", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        manager.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
