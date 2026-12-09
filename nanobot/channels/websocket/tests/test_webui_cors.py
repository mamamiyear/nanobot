import asyncio
import json
from contextlib import asynccontextmanager

import aiohttp
import pytest
from pydantic import ValidationError
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.session.manager import SessionManager
from nanobot.webui.gateway_services import build_gateway_services

ORIGIN = "https://webui.example:8443"


@asynccontextmanager
async def running_gateway(tmp_path, **options):
    config = WebSocketConfig(port=0, path="/ws", **options)
    bus = MessageBus()
    gateway = build_gateway_services(
        config=config, bus=bus, session_manager=SessionManager(tmp_path),
        static_dist_path=None, workspace_path=tmp_path, default_restrict_to_workspace=True,
        runtime_model_name=None, runtime_surface="browser", runtime_capabilities_overrides=None,
        config_path=tmp_path / "config.json",
    )
    channel = WebSocketChannel(config, bus, gateway=gateway)
    task = asyncio.create_task(channel.start())
    try:
        async with asyncio.timeout(10):
            while not channel._server:
                if task.done():
                    await task
                await asyncio.sleep(.01)
        yield f"http://127.0.0.1:{channel._server.sockets[0].getsockname()[1]}"
    finally:
        await channel.stop()
        await task


@pytest.mark.parametrize("path,method,headers", [
    ("/webui/bootstrap", "GET", "X-Nanobot-Auth"),
    ("/api/sessions", "GET", "Authorization"),
    ("/api/sessions/websocket%3Atopic/webui-thread", "GET", "Authorization, If-None-Match"),
    ("/api/session-search", "POST", "Authorization, Content-Type"),
    ("/api/link-preview", "POST", "Authorization, Content-Type"),
    ("/api/attachments", "POST", "Authorization, Content-Type, X-Attachment-Name"),
])
async def test_preflight_checks_origin_method_and_headers(tmp_path, path, method, headers):
    async with running_gateway(tmp_path, webui_allowed_origins=[ORIGIN]) as base, aiohttp.ClientSession() as http:
        request_headers = {
            "Origin": ORIGIN,
            "Access-Control-Request-Method": method,
            "Access-Control-Request-Headers": headers,
        }
        async with http.options(base + path, headers=request_headers) as response:
            assert response.status == 204
            assert response.headers["Access-Control-Allow-Origin"] == ORIGIN
            assert response.headers["Access-Control-Allow-Methods"] == method
            assert set(response.headers["Access-Control-Allow-Headers"].split(", ")) == set(headers.lower().split(", "))
            assert "Access-Control-Allow-Credentials" not in response.headers
            assert "Origin" in response.headers["Vary"].split(", ")
        for invalid in (
            {"Origin": "http://webui.example:8443"},
            {"Origin": "https://other.example:8443"},
            {"Origin": "https://webui.example"},
            {"Access-Control-Request-Method": "DELETE"},
            {"Access-Control-Request-Headers": headers + ", X-Unused"},
        ):
            async with http.options(base + path, headers={**request_headers, **invalid}) as response:
                assert response.status == 403
                assert "Access-Control-Allow-Origin" not in response.headers


async def test_allowed_origin_still_authenticates_bootstrap_api_websocket_and_upload(tmp_path):
    async with (
        running_gateway(tmp_path, webui_allowed_origins=[ORIGIN], token_issue_secret="browser-secret") as base,
        aiohttp.ClientSession(headers={"Origin": ORIGIN}) as http,
    ):
        for path in ("/webui/bootstrap", "/api/sessions", "/api/attachments", "/api/session-search", "/api/link-preview"):
            call = http.get if path in ("/webui/bootstrap", "/api/sessions") else http.post
            async with call(base + path) as response:
                assert response.status == 401
                assert response.headers["Access-Control-Allow-Origin"] == ORIGIN
                assert "Origin" in response.headers.getall("Vary")
        async with http.get(base + "/webui/bootstrap", headers={"X-Nanobot-Auth": "browser-secret"}) as response:
            assert response.status == 200
            boot = await response.json()
        headers = {"Authorization": f"Bearer {boot['api_token']}"}
        async with http.get(base + "/api/sessions", headers=headers) as response:
            assert response.status == 200
            assert (await response.json())["sessions"] == []
            assert response.headers["Access-Control-Allow-Origin"] == ORIGIN
        async with http.post(base + "/api/session-search", headers=headers, json={"query": "hello", "chatIds": []}) as response:
            assert response.status == 200
            assert response.headers["Access-Control-Allow-Origin"] == ORIGIN
        async with http.get(base + "/api/sessions", headers={**headers, "Origin": "https://other.example"}) as response:
            assert "Access-Control-Allow-Origin" not in response.headers
            assert "Origin" in response.headers.getall("Vary")
        async with http.get(base + "/api/remote-instances", headers=headers) as response:
            assert response.status == 403
            assert "Access-Control-Allow-Origin" not in response.headers
        async with http.post(base + "/api/attachments", headers=headers) as response:
            assert response.status == 401
        with pytest.raises(InvalidStatus) as unauthorized:
            async with connect(boot["ws_url"], origin=ORIGIN, proxy=None):
                pytest.fail("WebSocket accepted a connection without a token")
        assert unauthorized.value.response.status_code == 401
        async with connect(f"{boot['ws_url']}?token={boot['token']}", origin=ORIGIN, proxy=None) as ws:
            ready = json.loads(await ws.recv())
            upload = {"Authorization": f"Bearer {ready['upload']['token']}", "Content-Type": "text/plain"}
            async with http.post(base + ready["upload"]["path"], headers=upload, data=b"abc") as response:
                assert response.status == 201
                assert response.headers["Access-Control-Allow-Origin"] == ORIGIN
        async with http.post(base + "/api/attachments", headers=upload, data=b"abc") as response:
            assert response.status == 401


@pytest.mark.parametrize("origins", [[], [ORIGIN]])
async def test_same_origin_remains_available_without_a_bootstrap_secret(tmp_path, origins):
    async with running_gateway(tmp_path, webui_allowed_origins=origins) as base, aiohttp.ClientSession() as http:
        async with http.get(base + "/webui/bootstrap") as response:
            assert response.status == 200
            assert "Access-Control-Allow-Origin" not in response.headers
        async with http.get(base + "/webui/bootstrap", headers={"Origin": ORIGIN}) as response:
            assert response.status == 403
            assert response.headers.get("Access-Control-Allow-Origin") == (ORIGIN if origins else None)
        async with http.options(base + "/webui/bootstrap", headers={
            "Origin": ORIGIN, "Access-Control-Request-Method": "GET",
        }) as response:
            assert response.status == (204 if origins else 404)


@pytest.mark.parametrize("origin", ["*", "null", "https://webui.example/", "https://user@webui.example", "ws://webui.example"])
def test_invalid_webui_origin(origin):
    with pytest.raises(ValidationError, match="webui_allowed_origins"):
        WebSocketConfig(webui_allowed_origins=[origin])
