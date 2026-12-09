"""Opt-in browser access to the Gateway's WebUI HTTP routes."""

from __future__ import annotations

from collections.abc import Sequence
from urllib.parse import urlsplit

from aiohttp import web
from yarl import URL

from nanobot.channels.websocket.attachment_http import UPLOAD_PATH
from nanobot.webui.http_utils import safe_host_header
from nanobot.webui.link_preview import LINK_PREVIEW_PATH
from nanobot.webui.session_search import SESSION_SEARCH_PATH


def normalize_webui_origins(values: list[str]) -> list[str]:
    origins: list[str] = []
    for value in values:
        try:
            parsed = urlsplit(value)
            if (
                parsed.scheme not in {"http", "https"}
                or not safe_host_header(parsed.netloc)
                or parsed.path or "?" in value or "#" in value
                or any(char.isspace() or ord(char) < 32 for char in value)
            ):
                raise ValueError
            origins.append(str(URL(value).origin()))
        except ValueError as exc:
            raise ValueError(f"expected an HTTP(S) origin with no path: {value!r}") from exc
    return origins


def allowed_origin(origins: Sequence[str], values: Sequence[str]) -> str | None:
    if len(values) == 1 and values[0] in origins:
        return values[0]
    return None


class WebUICors:
    def __init__(self, origins: Sequence[str], token_issue_path: str) -> None:
        self._origins = tuple(origins)
        self._token_issue_path = token_issue_path

    def _route(self, path: str) -> tuple[str, tuple[str, ...]] | None:
        if path == UPLOAD_PATH:
            return "POST", ("authorization", "content-type", "x-attachment-name")
        if path == self._token_issue_path:
            return None
        if path in (SESSION_SEARCH_PATH, LINK_PREVIEW_PATH):
            return "POST", ("authorization", "content-type")
        if path == "/webui/bootstrap":
            return "GET", ("x-nanobot-auth",)
        if path.startswith("/api/media/"):
            return "GET", ("range",)
        if path.startswith("/api/") and not (
            path == "/api/remote-instances" or path.startswith("/api/remote-instances/")
        ):
            return "GET", ("authorization", "if-none-match")
        return None

    def response_headers(
        self, method: str, path: str, origins: Sequence[str],
    ) -> list[tuple[str, str]]:
        if not self._origins:
            return []
        route = self._route(path)
        if route is None or method != route[0]:
            return []
        origin = allowed_origin(self._origins, origins)
        headers = [("Vary", "Origin")]
        if origin is not None:
            headers.append(("Access-Control-Allow-Origin", origin))
        return headers

    def preflight(self, request: web.BaseRequest, path: str) -> web.Response | None:
        if not self._origins:
            return None
        route = self._route(path)
        if route is None:
            return None
        method, headers = route
        origin = allowed_origin(self._origins, request.headers.getall("Origin", []))
        methods = request.headers.getall("Access-Control-Request-Method", [])
        requested = {
            name.strip().lower()
            for value in request.headers.getall("Access-Control-Request-Headers", [])
            for name in value.split(",")
        }
        response = web.Response(status=403, headers={
            "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        })
        if origin is not None and methods == [method] and requested.issubset(headers):
            response.set_status(204)
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Methods"] = method
            if requested:
                response.headers["Access-Control-Allow-Headers"] = ", ".join(sorted(requested))
        response.force_close()
        return response
