# Deploy the WebUI on a static site

One WebUI build can connect directly to several Gateways. Use the same nanobot release for the WebUI and each Gateway. This example publishes the WebUI at `https://bots.example.com` and connects it to `https://gw-a.example.com` and `https://gw-b.example.com`.

## Configure the Gateways

Merge the following settings under `channels.websocket` in each Gateway’s own `config.json`. Set `NANOBOT_GATEWAY_A_SECRET` on Gateway A and `NANOBOT_GATEWAY_B_SECRET` on Gateway B before starting them. Use a separate strong secret for each Gateway. The example terminates HTTPS and WSS at each Gateway’s reverse proxy, which forwards traffic to the local Gateway listener on port `8765`.

**Gateway A**

```json
{
  "channels": {
    "websocket": {
      "enabled": true,
      "host": "127.0.0.1",
      "port": 8765,
      "path": "/ws",
      "publicWsUrl": "wss://gw-a.example.com/ws",
      "webuiAllowedOrigins": ["https://bots.example.com"],
      "tokenIssueSecret": "${NANOBOT_GATEWAY_A_SECRET}",
      "websocketRequiresToken": true
    }
  }
}
```

**Gateway B**

```json
{
  "channels": {
    "websocket": {
      "enabled": true,
      "host": "127.0.0.1",
      "port": 8765,
      "path": "/ws",
      "publicWsUrl": "wss://gw-b.example.com/ws",
      "webuiAllowedOrigins": ["https://bots.example.com"],
      "tokenIssueSecret": "${NANOBOT_GATEWAY_B_SECRET}",
      "websocketRequiresToken": true
    }
  }
}
```

`webuiAllowedOrigins` defaults to an empty list. Add origins as `scheme://host[:port]`, including a non-default port when used. Omit paths and trailing slashes. The allowlist authorizes browser access to WebUI HTTP responses. Sign-in still requires the Gateway’s bootstrap secret, API requests use issued bearer tokens, and uploads use the active WebSocket connection’s capability.

Restart each Gateway after editing its configuration. At each Gateway’s HTTPS endpoint, forward `GET /webui/bootstrap`, `GET /api/*`, and `POST` requests to `/api/attachments`, `/api/session-search`, and `/api/link-preview`. Forward their `OPTIONS` preflights and preserve request headers, bodies, and the Gateway’s CORS response headers. Forward WebSocket upgrades on `/ws` and preserve the request query. Use a proxy upload limit at least as large as the Gateway’s configured attachment limit. The public `wss://` URL must be reachable from the browser and its path must match `path`.

## Build and publish

```bash
cd webui
cp .env.example .env
```

Set `VITE_NANOBOT_BOTS` in `.env` to one JSON value. `default` is the ID to select when a visitor opens the site. Each Bot has a unique `id`, a display `name`, an HTTP(S) `apiBaseUrl`, and an optional public `iconUrl`.

```dotenv
VITE_NANOBOT_BOTS='{"default":"main","bots":[{"id":"main","name":"Main Bot","apiBaseUrl":"https://gw-a.example.com","iconUrl":"https://cdn.example.com/main.png"},{"id":"test","name":"Test Bot","apiBaseUrl":"https://gw-b.example.com"}]}'
```

Use HTTPS for API base URLs on an HTTPS site. The build embeds these values in the published JavaScript. Keep all values public and enter each Gateway’s secret in the WebUI sign-in form.

```bash
bun install --frozen-lockfile
bun run build
```

Publish the contents of `nanobot/web/dist/` from the repository root to the root of your static site, including `index.html`, `assets/`, and `brand/`. Serve the JavaScript and CSS with their normal MIME types. The browser connects directly to the configured Gateway. The static host only serves files, including the service worker and manifest.

For an object storage prefix such as `nanobot/`, build with the matching public base from `webui/`. This example keeps the output in `webui/dist/nanobot/`. Upload its contents under `nanobot/` and open `/nanobot/index.html`. For the Gateway allowlist, use the static site's origin such as `https://bots.example.com`.

```bash
bun run build --base=/nanobot/ --outDir dist/nanobot
```

Open the site, sign in to the selected Bot, and use the selector beside the workspace home button to change Gateways. The WebUI uses the built-in cat mark while an icon loads or when the image is unavailable. Changing the Bot list, URLs, or default requires a rebuild and another publication. Remove `VITE_NANOBOT_BOTS` entirely to build for same-origin serving by the Gateway or the standard Vite development proxy.

With multiple Gateways, opening the site without a specific page link shows New topic. Switching back to a Bot restores its last page in the current tab. Reloading or closing the tab clears this memory. Temporary chats end when you switch Gateways.

## Verify locally

With the checkout’s Python and WebUI dependencies installed, run these commands from the repository root. The browser check rebuilds the WebUI, serves it over loopback with a plain static server, and starts two Gateways with temporary data directories and a deterministic local model endpoint.

```bash
(cd webui && bun x playwright install chromium)
node webui/verification/separate-deployment.mjs .venv/bin/python
.venv/bin/python -m pytest -q nanobot/channels/websocket/tests/test_webui_cors.py
(cd webui && bun run test src/tests/vite-config.test.ts src/tests/bootstrap.test.ts src/tests/app-layout.test.tsx)
```
