import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import console from "node:console";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import { chromium, expect } from "@playwright/test";

const webui = path.resolve(import.meta.dirname, "..");
const repo = path.resolve(webui, "..");
const python = process.argv[2] ?? path.join(repo, ".venv/bin/python");
const scratch = await mkdtemp(path.join(tmpdir(), "nanobot-static-webui-"));
const children = new Set();
const gatewaySource = `
import sys
from pathlib import Path
from unittest.mock import patch

from tiktoken import Encoding

config_path = Path(sys.argv[1])
with patch.object(Path, "home", return_value=config_path.parent):
    from nanobot.cli.gateway_runtime import _run_gateway
    from nanobot.config.home import set_home_path
    from nanobot.config.loader import load_config, set_config_path
    from nanobot.utils import token_encoding

    set_home_path(config_path.parent)
    set_config_path(config_path)
    def offline_encoding():
        return Encoding(
            name="test-bytes", pat_str=r"(?s).",
            mergeable_ranks={bytes([value]): value for value in range(256)},
            special_tokens={"<|endoftext|>": 256},
        )

    with patch.object(token_encoding, "_build_encoding", offline_encoding):
        _run_gateway(load_config(), webui_static_dist=False, health_server_enabled=False)
`;

function start(command, args, options = {}) {
  const child = spawn(command, args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"], ...options });
  children.add(child);
  child.output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (text) => { child.output = (child.output + text).slice(-16_000); });
  }
  child.done = once(child, "close");
  return child;
}

async function stop(child) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await child.done;
  children.delete(child);
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function availablePort() {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// The Gateway runtime and both transports serve real requests against the local model fixture.
const model = createServer(async (request, response) => {
  const name = request.url.split("/")[1];
  if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) {
    response.writeHead(404).end();
    return;
  }
  const parts = [];
  for await (const chunk of request) parts.push(chunk);
  const body = JSON.parse(Buffer.concat(parts));
  const base = { id: "fixture", model: "fixture", created: 1 };
  const choice = { index: 0, finish_reason: "stop" };
  if (!body.stream) {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [
      { ...choice, message: { role: "assistant", content: `${name} topic` } },
    ] }));
    return;
  }
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta, finish_reason = null) => {
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ ...choice, delta, finish_reason }] })}\n\n`);
  };
  chunk({ role: "assistant", content: `${name} stream` });
  await delay(250);
  chunk({ content: " complete" });
  chunk({}, "stop");
  response.end("data: [DONE]\n\n");
});

async function configFor(name, port, modelPort, origin, wsHost) {
  const dir = path.join(scratch, name);
  await mkdir(dir);
  const config = path.join(dir, "config.json");
  const secret = `fixture-${name}-password`;
  const apiBaseUrl = `http://127.0.0.1:${port}`;
  const ws = `ws://${wsHost}:${port}/fixture-ws`;
  await writeFile(config, JSON.stringify({
    agents: { defaults: { workspace: path.join(dir, "workspace"), model: "fixture", provider: "custom" } },
    providers: { custom: { apiBase: `http://127.0.0.1:${modelPort}/${name}/v1`, apiKey: "fixture",
      api: { supportedApis: ["chat_completions"] } } },
    tools: { ssrfWhitelist: ["127.0.0.1/32"] },
    channels: { websocket: { enabled: true, host: "127.0.0.1", port, path: "/fixture-ws",
      publicWsUrl: ws, webuiAllowedOrigins: [origin], tokenIssueSecret: secret, tokenTtlS: 30 } },
  }));
  return { config, secret, apiBaseUrl, ws };
}

async function ready(url, status = 200) {
  await expect.poll(async () => {
    try { return (await globalThis.fetch(url, { signal: globalThis.AbortSignal.timeout(1000) })).status; }
    catch { return 0; }
  }, { timeout: 12_000 }).toBe(status);
}

let browser;
let releaseOldResponses;
try {
  const modelPort = await listen(model);
  const staticPort = await availablePort();
  const staticOrigin = `http://127.0.0.1:${staticPort}`;
  const main = await configFor("main", await availablePort(), modelPort, staticOrigin, "localhost");
  const test = await configFor("test", await availablePort(), modelPort, staticOrigin, "127.0.0.1");
  const mainIcon = `${staticOrigin}/brand/nanobot_favicon_32.png`;
  const testIcon = `${staticOrigin}/missing-bot-icon.png`;
  const dist = path.join(scratch, "webui");
  const build = start("bun", ["run", "build", "--outDir", dist], { cwd: webui, env: { ...process.env,
    VITE_NANOBOT_BOTS: JSON.stringify({ default: "main", bots: [
      { id: "main", name: "Main Bot", apiBaseUrl: main.apiBaseUrl, iconUrl: mainIcon },
      { id: "test", name: "Test Bot", apiBaseUrl: test.apiBaseUrl, iconUrl: testIcon },
    ] }),
  } });
  assert.equal((await build.done)[0], 0, build.output);
  children.delete(build);
  console.log("Built production assets with two Bots");

  start(python, ["-m", "http.server", String(staticPort), "--bind", "127.0.0.1", "--directory", dist]);
  start(python, ["-c", gatewaySource, main.config]);
  let testGateway = start(python, ["-c", gatewaySource, test.config]);
  await Promise.all([ready(staticOrigin), ready(main.apiBaseUrl, 404), ready(test.apiBaseUrl, 404)]);

  browser = await chromium.launch();
  const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block", viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    globalThis.localStorage.setItem("nanobot-webui.active-dialogues-panel", JSON.stringify({ pinned: true }));
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const requests = [];
  const issued = new Map();
  const sockets = [];
  page.on("request", (request) => requests.push(request));
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (url.pathname !== "/webui/bootstrap" || !response.ok()) return;
    const body = await response.json().catch(() => null);
    if (!body?.api_token) return;
    const tokens = issued.get(url.origin) ?? [];
    tokens.push(body.api_token);
    issued.set(url.origin, tokens);
  });
  page.on("websocket", (socket) => {
    const observed = { socket, frames: [] };
    sockets.push(observed);
    socket.on("framereceived", ({ payload }) => observed.frames.push(JSON.parse(payload.toString())));
  });
  const selector = (name) => page.getByRole("button", { name: `Switch bot (${name} Bot)` });
  const switchBot = async (from, to) => {
    await selector(from).click();
    await page.getByRole("menuitemradio", { name: `${to} Bot` }).click();
    await expect(selector(to)).toBeVisible();
  };
  const password = page.getByLabel("WebUI password");
  const composer = page.getByRole("textbox", { name: /^Message / });
  const login = async (secret) => {
    await password.fill(secret);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(password).toBeHidden();
    await expect(composer).toBeEnabled({ timeout: 12_000 });
  };
  const send = async (text) => {
    await composer.fill(text);
    await page.getByRole("button", { name: "Send message" }).click();
  };
  const mark = page.locator("[data-bot-mark]:visible");
  const builtInMark = () => mark.locator('img[src="/brand/nanobot_mark.svg"]');
  const socketFor = (gateway) => sockets.filter(({ socket }) => socket.url().split("?")[0] === gateway.ws);
  const expectReady = (gateway, count = 1) => expect.poll(() => socketFor(gateway).filter(
    ({ frames }) => frames.some((frame) => frame.event === "ready"),
  ).length, { timeout: 12_000 }).toBeGreaterThanOrEqual(count);
  const expectStream = async (gateway, label, count = 1) => {
    const deltas = () => socketFor(gateway).flatMap(({ frames }) => frames).filter((frame) => frame.event === "delta");
    await expect.poll(() => deltas().filter((frame) => frame.text === `${label} stream`).length, { timeout: 12_000 }).toBeGreaterThanOrEqual(count);
    await expect.poll(() => deltas().filter((frame) => frame.text === " complete").length, { timeout: 12_000 }).toBeGreaterThanOrEqual(count);
    await expect(page.getByText(`${label} stream complete`, { exact: true }).last()).toBeVisible({ timeout: 12_000 });
  };

  await page.goto(staticOrigin);
  await expect(selector("Main")).toBeVisible();
  await expect(password).toBeVisible();
  await expect(mark.locator(`img[src="${mainIcon}"]`)).toBeVisible();
  await switchBot("Main", "Test");
  await expect(password).toBeVisible();
  await expect.poll(() => requests.some((request) => request.url() === testIcon)).toBe(true);
  await expect(builtInMark()).toBeVisible();
  await expect(mark.locator(`img[src="${testIcon}"]`)).toBeHidden();
  await switchBot("Test", "Main");
  await login(main.secret);
  await expectReady(main);
  const attachment = Buffer.from("cross-origin attachment contents\n");
  const image = await readFile(path.join(dist, "brand/nanobot_favicon_32.png"));
  await page.locator('input[type="file"]').setInputFiles([
    { name: "sample.txt", mimeType: "text/plain", buffer: attachment },
    { name: "sample.png", mimeType: "image/png", buffer: image },
  ]);
  const uploaded = page.waitForResponse((response) => response.url() === `${main.apiBaseUrl}/api/attachments` && response.status() === 201);
  await send("Main attachment topic");
  await uploaded;
  await expectStream(main, "main");
  const preview = page.locator('main img[src*="/api/media/"]');
  await expect(preview).toHaveAttribute("src", new RegExp(`^${main.apiBaseUrl}/api/media/`));
  await expect.poll(() => preview.evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  const link = page.getByRole("link", { name: /^Download .*sample\.txt$/ });
  await expect(link).toHaveAttribute("href", new RegExp(`^${main.apiBaseUrl}/api/media/.*download=.*sample\\.txt$`));
  const filename = await link.getAttribute("download");
  const downloading = page.waitForEvent("download");
  await link.click();
  const download = await downloading;
  assert.equal(download.suggestedFilename(), filename);
  assert.deepEqual(await readFile(await download.path()), attachment);
  const chats = page.getByRole("region", { name: "Active topics" });
  const mainTopic = chats.getByRole("button", { name: /main stream complete|Main attachment topic/i }).first();
  const testTopic = chats.getByRole("button", { name: /test stream complete|Test topic only/i }).first();
  await expect(mainTopic).toBeVisible();
  await page.getByTestId("topbar-new-chat-button").click();
  await composer.fill("Main-only unsent draft");
  console.log("Default selection, icon fallback, sign-in, streaming, session list, and attachment round trip passed");

  await switchBot("Main", "Test");
  await expect(password).toBeEmpty();
  await login(test.secret);
  await expect(composer).toBeEmpty();
  await expectReady(test);
  await send("Test topic only");
  await expectStream(test, "test");
  await expect(testTopic).toBeVisible();
  await expect(mainTopic).toHaveCount(0);

  const oldResponses = new Promise((resolve) => { releaseOldResponses = resolve; });
  let sessionsDelayed = false;
  let iconDelayed = false;
  await page.route((url) => url.origin === main.apiBaseUrl && url.pathname === "/api/sessions" && !url.searchParams.has("view"), async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    sessionsDelayed = response.ok() && payload.sessions.length > 0;
    await oldResponses;
    await route.fulfill({ response, json: payload }).catch(() => {});
  });
  await page.route(mainIcon, async (route) => {
    iconDelayed = true;
    await oldResponses;
    await route.continue().catch(() => {});
  });
  await switchBot("Test", "Main");
  await expectReady(main, 2);
  await expect.poll(() => sessionsDelayed && iconDelayed).toBe(true);
  await expect(builtInMark()).toBeVisible();
  await expect(composer).toHaveValue("Main-only unsent draft");
  const oldSocket = socketFor(main).at(-1).socket;
  await switchBot("Main", "Test");
  await expectReady(test, 2);
  releaseOldResponses();
  await expect.poll(() => oldSocket.isClosed()).toBe(true);
  await expect(testTopic).toBeVisible();
  await expect(mainTopic).toHaveCount(0);
  await expect(composer).toBeEmpty();
  await expect(builtInMark()).toBeVisible();
  await page.unrouteAll({ behavior: "wait" });

  const beforeRestart = socketFor(test).length;
  await stop(testGateway);
  await switchBot("Test", "Main");
  await expectReady(main, 3);
  await switchBot("Main", "Test");
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await switchBot("Test", "Main");
  await expectReady(main, 4);
  testGateway = start(python, ["-c", gatewaySource, test.config]);
  await ready(test.apiBaseUrl, 404);
  await switchBot("Main", "Test");
  await expectReady(test, beforeRestart + 1);

  const liveTestSocket = socketFor(test).at(-1).socket;
  const reconnects = socketFor(test).filter(({ frames }) => frames.some((frame) => frame.event === "ready")).length;
  await stop(testGateway);
  await expect.poll(() => liveTestSocket.isClosed()).toBe(true);
  testGateway = start(python, ["-c", gatewaySource, test.config]);
  await ready(test.apiBaseUrl, 404);
  await expectReady(test, reconnects + 1);
  const refreshed = issued.get(test.apiBaseUrl)?.length ?? 0;
  await expect.poll(() => issued.get(test.apiBaseUrl)?.length ?? 0, { timeout: 20_000 }).toBeGreaterThan(refreshed);
  await send("After reconnect and refresh");
  await expectStream(test, "test", 2);
  const currentTestToken = issued.get(test.apiBaseUrl).at(-1);
  await expect.poll(() => requests.some((request) => {
    const url = new URL(request.url());
    return url.origin === test.apiBaseUrl && url.pathname === "/api/sessions"
      && request.headers().authorization === `Bearer ${currentTestToken}`;
  })).toBe(true);
  console.log("Rapid switching, offline recovery, process restart, and in-place API token refresh passed");

  for (const request of requests) {
    const url = new URL(request.url());
    if (request.resourceType() === "script") assert.equal(url.origin, staticOrigin);
    if (!url.pathname.startsWith("/api/") && url.pathname !== "/webui/bootstrap") continue;
    const gateway = [main, test].find(({ apiBaseUrl }) => url.origin === apiBaseUrl);
    assert.ok(gateway, `Unexpected Gateway origin for ${url.pathname}: ${url.origin}`);
    const headers = request.headers();
    if (headers["x-nanobot-auth"]) assert.equal(headers["x-nanobot-auth"], gateway.secret);
    if (headers.authorization && url.pathname !== "/api/attachments") {
      assert.ok(issued.get(url.origin)?.some((token) => headers.authorization === `Bearer ${token}`), `Wrong bearer scope for ${url.origin}${url.pathname}`);
    }
    assert.equal(headers.cookie, undefined);
  }
  console.log("Gateway credentials and assets stayed on their respective origins");
} catch (error) {
  for (const child of children) if (child.output) console.error(child.output);
  throw error;
} finally {
  releaseOldResponses?.();
  await browser?.close();
  await Promise.all([...children].map(stop));
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  await rm(scratch, { recursive: true, force: true });
}
