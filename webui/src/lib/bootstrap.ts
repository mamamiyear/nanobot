import type { BootstrapResponse } from "./types";
import { fetchWithTimeout } from "./http";
import { gatewayStorageKey } from "./gateway-storage";

const SECRET_STORAGE_KEY = "nanobot-webui.bootstrap-secret";
const URL_SECRET_PARAM = "bootstrapSecret";

export class BootstrapAuthRequiredError extends Error {
  constructor(message = "bootstrap authentication required") {
    super(message);
    this.name = "BootstrapAuthRequiredError";
  }
}

export class WebUIContractError extends Error {
  constructor(readonly kind: "unknown" | "update_client" | "update_host") {
    super(`Gateway WebUI compatibility: ${kind}`);
  }
}

function checkWebUIContract(contract: NonNullable<BootstrapResponse["terminal"]>["webui"]): void {
  // Same protocol and core capability used by the Gateway's local-client contract.
  const version = 1;
  const { min_protocol: min, max_protocol: max, capabilities } = contract ?? {};
  if (typeof min !== "number" || typeof max !== "number" || !Number.isSafeInteger(min)
    || !Number.isSafeInteger(max) || min < 1 || min > max
    || !Array.isArray(capabilities) || !capabilities.every((capability) => typeof capability === "string")) {
    throw new WebUIContractError("unknown");
  }
  if (min > version) throw new WebUIContractError("update_client");
  if (max < version || !capabilities.includes("webui.core.v1")) throw new WebUIContractError("update_host");
}

export function loadSavedSecret(scope?: string): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(gatewayStorageKey(SECRET_STORAGE_KEY, scope)) ?? "";
  } catch {
    return "";
  }
}

export function saveSecret(secret: string, scope?: string): void {
  try {
    window.localStorage.setItem(gatewayStorageKey(SECRET_STORAGE_KEY, scope), secret);
  } catch {
    // ignore storage errors (private mode, etc.)
  }
}

export function clearSavedSecret(scope?: string): void {
  try {
    window.localStorage.removeItem(gatewayStorageKey(SECRET_STORAGE_KEY, scope));
  } catch {
    // ignore
  }
}

export function consumeUrlBootstrapSecret(): string {
  if (typeof window === "undefined") return "";
  const hash = window.location.hash || "";
  const queryStart = hash.indexOf("?");
  if (queryStart < 0) return "";

  const path = hash.slice(0, queryStart) || "#/";
  const query = hash.slice(queryStart + 1);
  const params = new URLSearchParams(query);
  const secret = params.get(URL_SECRET_PARAM)?.trim() || "";
  if (!secret) return "";

  params.delete(URL_SECRET_PARAM);
  const nextQuery = params.toString();
  const nextHash = `${path}${nextQuery ? `?${nextQuery}` : ""}`;
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${window.location.search}${nextHash}`,
  );
  return secret;
}

/**
 * Fetch a short-lived token + the WebSocket path from the gateway's
 * ``/webui/bootstrap`` endpoint.
 */
export async function fetchBootstrap(
  baseUrl: string = "",
  secret: string = "",
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<BootstrapResponse> {
  const headers: Record<string, string> = {};
  if (secret) {
    headers["X-Nanobot-Auth"] = secret;
  }
  const res = await fetchWithTimeout(`${baseUrl}/webui/bootstrap`, {
    method: "GET",
    ...(baseUrl ? { credentials: "omit", redirect: "error" } : { credentials: "same-origin" }),
    headers,
    signal,
  }, timeoutMs);
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new BootstrapAuthRequiredError(`bootstrap failed: HTTP ${res.status}`);
    }
    throw new Error(`bootstrap failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as BootstrapResponse;
  if (!body.ws_path) {
    throw new Error("bootstrap response missing ws_path");
  }
  if (baseUrl) checkWebUIContract(body.terminal?.webui);
  return body;
}

/** Derive a WebSocket URL from the current window location and the server-provided path.
 *
 * Keeps the path segment exactly as the server registered it: the root ``/``
 * stays ``/`` and non-root paths are not given an extra trailing slash. This
 * matters because some WS servers dispatch handshakes based on the literal
 * path, not a normalised form.
 */
export function deriveWsUrl(
  wsPath: string,
  token: string | null | undefined,
  wsUrl?: string | null,
  baseUrl?: string,
): string {
  const query = token ? `?token=${encodeURIComponent(token)}` : "";
  const path = wsPath && wsPath.startsWith("/") ? wsPath : `/${wsPath || ""}`;
  if (baseUrl) {
    let url: URL | undefined;
    if (wsUrl && /^wss?:\/\//i.test(wsUrl)) {
      try {
        const advertised = new URL(wsUrl);
        if (!advertised.username && !advertised.password && !advertised.hash) url = advertised;
      } catch {
        // Use the configured Gateway and the registered path.
      }
    }
    if (!url) {
      url = new URL(`${baseUrl}${path}`);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    }
    if (token) url.searchParams.set("token", token);
    return url.href;
  }
  if (typeof window !== "undefined" && window.location.port === "5173") {
    const host = window.location.hostname.includes(":")
      ? `[${window.location.hostname}]`
      : window.location.hostname;
    let scheme = "ws";
    let port = "8765";
    if (wsUrl && /^wss?:\/\//i.test(wsUrl)) {
      const upstream = new URL(wsUrl);
      scheme = upstream.protocol === "wss:" ? "wss" : "ws";
      port = upstream.port;
    }
    const authority = port ? `${host}:${port}` : host;
    return `${scheme}://${authority}${path}${query}`;
  }
  if (wsUrl && /^(wss?|nanobot-host):\/\//i.test(wsUrl)) {
    if (!token) return wsUrl;
    const join = wsUrl.includes("?") ? "&" : "?";
    return `${wsUrl}${join}token=${encodeURIComponent(token)}`;
  }
  if (typeof window === "undefined") {
    return `ws://127.0.0.1:8765${path}${query}`;
  }
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  const host = window.location.host;
  return `${scheme}://${host}${path}${query}`;
}
