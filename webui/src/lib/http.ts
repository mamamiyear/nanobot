const DEFAULT_HTTP_TIMEOUT_MS = 20_000;

export class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = "RequestTimeoutError";
  }
}

/** Explicit Gateway credentials travel with their destination and connection lifetime. */
export type GatewayAuth = string | Readonly<{
  token: string;
  baseUrl: string;
  signal: AbortSignal;
}>;

export function gatewayBearer(auth: GatewayAuth): string {
  return typeof auth === "string" ? auth : auth.token;
}

export async function fetchGateway(
  path: string,
  auth: GatewayAuth,
  init: RequestInit & { headers?: Record<string, string> } = {},
  timeoutMs?: number,
): Promise<Response> {
  const headers = { ...init.headers, Authorization: `Bearer ${gatewayBearer(auth)}` };
  if (typeof auth === "string") {
    return fetchWithTimeout(path, { ...init, headers, credentials: "same-origin" }, timeoutMs);
  }
  if (!path.startsWith("/api/")) throw new Error("Invalid Gateway API path");
  const signal = init.signal ? AbortSignal.any([auth.signal, init.signal]) : auth.signal;
  signal.throwIfAborted();
  return fetchWithTimeout(`${auth.baseUrl}${path}`, {
    ...init, headers, signal, credentials: "omit", redirect: "error",
  }, timeoutMs);
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<Response> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetch(input, init);
  }

  const controller = typeof AbortController !== "undefined"
    ? new AbortController()
    : null;
  const externalSignal = init.signal;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const signal = controller && externalSignal
    ? AbortSignal.any([controller.signal, externalSignal]) : controller?.signal ?? externalSignal;

  try {
    const request = fetch(input, {
      ...init,
      signal,
    });
    const timeout = new Promise<Response>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new RequestTimeoutError(timeoutMs));
        controller?.abort();
      }, timeoutMs);
    });
    return await Promise.race([request, timeout]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}
