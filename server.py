#!/usr/bin/env python3
"""马原刷题单机版 · 本地 HTTP 服务与状态原子落盘"""

from __future__ import annotations

import argparse
import errno
import json
import mimetypes
import os
import pathlib
import socket
import sys
import threading
import time
import urllib.parse
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

BASE_DIR = pathlib.Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18765
MAX_BODY_BYTES = 50 * 1024 * 1024  # 50 MB safety cap
ALLOWED_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}

TEXT_MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}


def make_default_state() -> dict[str, Any]:
    return {
        "version": 2,
        "activeBankId": "mayuan_single",
        "customBanks": [],
        "progress": {},
        "wrongBook": {},
    }


def sanitize_state_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("状态数据必须是 JSON 对象")

    active_bank_id = payload.get("activeBankId", "mayuan_single")
    if not isinstance(active_bank_id, str) or not active_bank_id.strip():
        active_bank_id = "mayuan_single"

    custom_banks = payload.get("customBanks", [])
    if not isinstance(custom_banks, list):
        raise ValueError("customBanks 必须是数组")

    progress = payload.get("progress", {})
    if not isinstance(progress, dict):
        raise ValueError("progress 必须是对象")

    wrong_book = payload.get("wrongBook", {})
    if not isinstance(wrong_book, dict):
        raise ValueError("wrongBook 必须是对象")

    cleaned: dict[str, Any] = {
        "version": 2,
        "activeBankId": active_bank_id,
        "customBanks": custom_banks,
        "progress": progress,
        "wrongBook": wrong_book,
    }
    if isinstance(payload.get("updatedAt"), (int, float)):
        cleaned["updatedAt"] = int(payload["updatedAt"])
    return cleaned


class StateStore:
    """Thread-safe atomic JSON state store."""

    def __init__(self, data_dir: pathlib.Path) -> None:
        self.data_dir = data_dir.resolve()
        self.state_path = self.data_dir / "state.json"
        self._lock = threading.Lock()

    def ensure_dir(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)

    def read_state(self) -> dict[str, Any]:
        with self._lock:
            if not self.state_path.exists():
                return make_default_state()
            try:
                raw = self.state_path.read_text(encoding="utf-8")
                parsed = json.loads(raw)
                return sanitize_state_payload(parsed)
            except Exception:
                self.ensure_dir()
                ts = time.strftime("%Y%m%d-%H%M%S")
                backup_name = f"state.corrupt.{ts}.json"
                backup_path = self.data_dir / backup_name
                counter = 1
                while backup_path.exists():
                    backup_name = f"state.corrupt.{ts}-{counter}.json"
                    backup_path = self.data_dir / backup_name
                    counter += 1
                try:
                    os.replace(self.state_path, backup_path)
                except OSError:
                    pass
                fallback = make_default_state()
                fallback["_corruptRecovered"] = True
                fallback["_corruptBackup"] = backup_name
                return fallback

    def write_state(self, payload: Any) -> int:
        cleaned = sanitize_state_payload(payload)
        saved_at = int(time.time() * 1000)
        cleaned["updatedAt"] = saved_at
        serialized = json.dumps(cleaned, ensure_ascii=False, indent=2) + "\n"
        encoded = serialized.encode("utf-8")

        with self._lock:
            self.ensure_dir()
            tmp_name = f".state.{os.getpid()}.{threading.get_ident()}.{time.time_ns()}.tmp"
            tmp_path = self.data_dir / tmp_name
            try:
                with open(tmp_path, "wb") as fh:
                    fh.write(encoded)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp_path, self.state_path)
            except Exception:
                try:
                    if tmp_path.exists():
                        tmp_path.unlink()
                except OSError:
                    pass
                raise
        return saved_at


class QuizHTTPServer(ThreadingHTTPServer):
    # On Windows, SO_REUSEADDR allows binding over an active listener instead of
    # raising WSAEADDRINUSE, which breaks automatic port fallback.
    allow_reuse_address = sys.platform != "win32"
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        store: StateStore,
        web_dir: pathlib.Path,
    ) -> None:
        self.store = store
        self.web_dir = web_dir.resolve()
        super().__init__(server_address, handler_cls)


class QuizRequestHandler(BaseHTTPRequestHandler):
    server: QuizHTTPServer

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
        # Keep console output clean for desktop users.
        return

    def _send_json(self, status: HTTPStatus, obj: Any, no_store: bool = True) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if no_store:
            self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(
        self,
        status: HTTPStatus,
        body: bytes,
        content_type: str,
        cache_control: str = "no-cache",
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _handle_state_save(self) -> None:
        try:
            content_len = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "无效的 Content-Length"})
            return

        if content_len <= 0:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "请求体不能为空"})
            return
        if content_len > MAX_BODY_BYTES:
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {"ok": False, "error": "数据体积超过限制"},
            )
            return

        raw = self.rfile.read(content_len)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": f"JSON 解析失败: {exc}"})
            return

        try:
            saved_at = self.server.store.write_state(payload)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return
        except OSError as exc:
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"ok": False, "error": f"写入本地文件失败: {exc}"},
            )
            return

        self._send_json(HTTPStatus.OK, {"ok": True, "savedAt": saved_at})

    def _serve_static(self, req_path: str) -> None:
        rel = urllib.parse.unquote(req_path)
        if rel in ("", "/"):
            rel = "/index.html"
        rel_clean = rel.lstrip("/")
        candidate = (self.server.web_dir / rel_clean).resolve()

        try:
            candidate.relative_to(self.server.web_dir)
        except ValueError:
            self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "禁止访问该路径"})
            return

        if candidate.is_dir():
            candidate = (candidate / "index.html").resolve()

        if not candidate.is_file():
            self._send_bytes(
                HTTPStatus.NOT_FOUND,
                "404 Not Found".encode("utf-8"),
                "text/plain; charset=utf-8",
            )
            return

        suffix = candidate.suffix.lower()
        content_type = TEXT_MIME_TYPES.get(suffix)
        if not content_type:
            guessed, _ = mimetypes.guess_type(str(candidate))
            content_type = guessed or "application/octet-stream"
            if content_type.startswith("text/") and "charset=" not in content_type:
                content_type += "; charset=utf-8"

        try:
            data = candidate.read_bytes()
        except OSError:
            self._send_bytes(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                "500 Internal Server Error".encode("utf-8"),
                "text/plain; charset=utf-8",
            )
            return

        self._send_bytes(HTTPStatus.OK, data, content_type, cache_control="no-cache")

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == "/api/health":
            self._send_json(HTTPStatus.OK, {"ok": True})
            return

        if path == "/api/state":
            state = self.server.store.read_state()
            self._send_json(HTTPStatus.OK, state)
            return

        if path.startswith("/api/"):
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "未知 API 路径"})
            return

        self._serve_static(path)

    def do_PUT(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/api/state":
            self._handle_state_save()
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "未知 API 路径"})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/api/state":
            self._handle_state_save()
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "未知 API 路径"})


def bind_server_with_fallback(
    host: str,
    start_port: int,
    store: StateStore,
    web_dir: pathlib.Path,
    max_attempts: int = 200,
) -> tuple[QuizHTTPServer, int]:
    last_err: OSError | None = None
    for offset in range(max_attempts):
        port = start_port + offset
        if port > 65535:
            break
        try:
            srv = QuizHTTPServer((host, port), QuizRequestHandler, store=store, web_dir=web_dir)
            return srv, port
        except OSError as exc:
            last_err = exc
            if exc.errno in (errno.EADDRINUSE, 10048, 98, 48, errno.EACCES, 10013):
                continue
            raise
    raise RuntimeError(f"无法在 {host}:{start_port}-{start_port + max_attempts - 1} 绑定端口: {last_err}")


def configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="马原刷题单机版（含错题本与重做）本地服务")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"监听地址（仅限本机回环，默认 {DEFAULT_HOST}）")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"起始端口（默认 {DEFAULT_PORT}，占用时自动顺延）")
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    parser.add_argument("--data-dir", default=str(BASE_DIR / "data"), help="数据目录（默认程序同目录下 data）")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    args = parse_args(argv)

    host = args.host.strip()
    if host not in ALLOWED_LOOPBACK_HOSTS:
        print(f"安全限制：仅允许绑定本机回环地址（127.0.0.1 / localhost），已拒绝 {host}", file=sys.stderr)
        return 1

    if not WEB_DIR.is_dir() or not (WEB_DIR / "index.html").is_file():
        print(f"错误：未找到前端资源目录 {WEB_DIR}", file=sys.stderr)
        return 1

    data_dir = pathlib.Path(args.data_dir).resolve()
    store = StateStore(data_dir)
    store.ensure_dir()

    try:
        server, actual_port = bind_server_with_fallback(host, args.port, store, WEB_DIR)
    except Exception as exc:
        print(f"启动失败：{exc}", file=sys.stderr)
        return 1

    url = f"http://{host}:{actual_port}"
    print("=" * 50)
    print("  马原刷题单机版（含错题本与重做）已启动")
    print("=" * 50)
    if actual_port != args.port:
        print(f"提示：端口 {args.port} 已被占用，已自动切换至 {actual_port}")
    print(f"访问地址：{url}")
    print(f"数据文件：{store.state_path}")
    print("停止服务：在当前窗口按 Ctrl+C 即可安全退出")
    print("=" * 50, flush=True)

    if not args.no_browser:
        def _open() -> None:
            time.sleep(0.35)
            try:
                webbrowser.open(url)
            except Exception:
                pass

        threading.Thread(target=_open, daemon=True).start()

    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        print("\n正在关闭马原刷题服务，再见！")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
