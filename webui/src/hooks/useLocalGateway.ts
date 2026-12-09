import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  BootstrapAuthRequiredError,
  clearSavedSecret,
  consumeUrlBootstrapSecret,
  deriveWsUrl,
  fetchBootstrap,
  loadSavedSecret,
  saveSecret,
  WebUIContractError,
} from "@/lib/bootstrap";
import { takePrefetchedBootstrap } from "@/lib/bootstrap-prefetch";
import { botStorageScope } from "@/lib/bots";
import { clearStoredComposerDrafts } from "@/lib/composer-draft";
import { gatewayStorageKey } from "@/lib/gateway-storage";
import type { GatewayAuth } from "@/lib/http";
import { NanobotClient } from "@/lib/nanobot-client";
import { activateReloadCache, clearReloadCache } from "@/lib/reload-cache";
import { createRuntimeHost, isNativeRuntime, toRuntimeSurface } from "@/lib/runtime";
import type { BootstrapResponse, RuntimeSurface } from "@/lib/types";
import { webuiThreadCache } from "@/lib/webui-thread-cache";
import { RESTART_ROUTE_KEY, RESTART_STARTED_KEY, rememberRestartRoute } from "@/shell-route";
import type { BotConfig } from "../../bot-config";

type ReadyGateway = {
  status: "ready";
  client: NanobotClient;
  token: GatewayAuth;
  tokenExpiresAt: number | null;
  modelName: string | null;
  ingressLimits: BootstrapResponse["limits"] | null;
  runtimeSurface: RuntimeSurface;
  webuiCapabilities: string[];
};

type GatewayState = ReadyGateway | { status: "loading" } | { status: "auth" }
  | { status: "error"; message: string; compatibility?: WebUIContractError["kind"] };

function bootstrapCredentials(boot: BootstrapResponse, fallbackSurface: RuntimeSurface) {
  const capabilities = boot.terminal?.webui?.capabilities;
  return {
    token: boot.api_token ?? "",
    tokenExpiresAt: boot.expires_in ? Date.now() + Math.max(0, boot.expires_in) * 1000 : null,
    runtimeSurface: isNativeRuntime(boot.runtime_surface) ? "native"
      : boot.runtime_surface ? toRuntimeSurface(boot.runtime_surface) : fallbackSurface,
    webuiCapabilities: Array.isArray(capabilities) ? capabilities.filter((entry) => typeof entry === "string") : [],
  };
}

function tokenRefreshDelayMs(expiresAt: number): number {
  const remaining = Math.max(0, expiresAt - Date.now());
  return Math.max(5_000, remaining - Math.min(30_000, Math.max(1_000, remaining / 2)));
}

function isBootstrapAuthRequired(error: unknown): boolean {
  if (error instanceof BootstrapAuthRequiredError) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("HTTP 401") || msg.includes("HTTP 403");
}

function clearGatewayCaches(scope?: string) {
  clearReloadCache(scope);
  clearStoredComposerDrafts(scope);
  if (!scope) webuiThreadCache.clear();
}

/** Owns one Gateway connection for the lifetime of the mounted application. */
export function useLocalGateway(prefetchChat: () => void, bot?: BotConfig) {
  const [state, setState] = useState<GatewayState>({ status: "loading" });
  const owner = useRef<NanobotClient | null>(null);
  const attempt = useRef(0);
  const lifetime = useRef<AbortController | null>(null);
  const baseUrl = bot?.apiBaseUrl ?? "";
  const scope = bot ? botStorageScope(bot) : undefined;

  const closeGateway = useCallback(() => {
    lifetime.current?.abort();
    lifetime.current = null;
    const client = owner.current;
    owner.current = null;
    client?.close();
  }, []);

  const signInAgain = useCallback(() => {
    closeGateway();
    clearGatewayCaches(scope);
    setState({ status: "auth" });
  }, [closeGateway, scope]);

  const showGatewayError = useCallback((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const compatibility = baseUrl && error instanceof WebUIContractError ? error.kind : undefined;
    if (compatibility) closeGateway();
    setState({ status: "error", message, compatibility });
  }, [baseUrl, closeGateway]);

  const refreshClient = useCallback(async (
    client: NanobotClient, secret: string, fallbackSurface: RuntimeSurface, signal?: AbortSignal,
  ) => {
    if (owner.current !== client) throw new DOMException("Gateway client changed", "AbortError");
    const gateway = client.gateway;
    const boot = gateway ? await fetchBootstrap(baseUrl, secret, undefined,
      signal ? AbortSignal.any([gateway.signal, signal]) : gateway.signal) : await fetchBootstrap("", secret);
    signal?.throwIfAborted();
    if (owner.current !== client) throw new DOMException("Gateway client changed", "AbortError");
    const url = gateway ? deriveWsUrl(boot.ws_path, boot.token, boot.ws_url, baseUrl)
      : deriveWsUrl(boot.ws_path, boot.token, boot.ws_url);
    const credentials = bootstrapCredentials(boot, fallbackSurface);
    const host = createRuntimeHost(credentials.runtimeSurface, boot.runtime_capabilities);
    if (!gateway && host.socketFactory) client.updateUrl(url, host.socketFactory);
    else client.updateUrl(url);
    client.updateMaxFrameBytes(boot.limits?.transport.max_frame_bytes);
    setState((current) => current.status === "ready" && current.client === client ? {
      ...current,
      ...credentials,
      token: gateway ? { ...gateway, token: credentials.token } : credentials.token,
      modelName: boot.model_name ?? current.modelName,
      ingressLimits: boot.limits ?? current.ingressLimits,
    } : current);
    return { token: credentials.token, url };
  }, [baseUrl]);

  const secretRef = useRef("");
  const bootstrapWithSecret = useCallback((
    secret: string,
    onAuthRejected?: () => void,
    prefetchedPromise?: Promise<BootstrapResponse>,
  ) => {
    const generation = ++attempt.current;
    closeGateway();
    const controller = new AbortController();
    lifetime.current = controller;
    const gateway = scope ? { baseUrl, scope, signal: controller.signal } : undefined;
    prefetchChat();
    if (!onAuthRejected) setState({ status: "loading" });
    void (async () => {
      try {
        const boot = gateway ? await fetchBootstrap(baseUrl, secret, undefined, controller.signal)
          : await (prefetchedPromise ?? fetchBootstrap("", secret));
        if (generation !== attempt.current) return;
        if (secret) saveSecret(secret, scope);
        const url = gateway ? deriveWsUrl(boot.ws_path, boot.token, boot.ws_url, baseUrl)
          : deriveWsUrl(boot.ws_path, boot.token, boot.ws_url);
        if (!gateway) activateReloadCache(url);
        const credentials = bootstrapCredentials(boot, "browser");
        const host = createRuntimeHost(credentials.runtimeSurface, boot.runtime_capabilities);
        const client: NanobotClient = new NanobotClient({
          url,
          maxFrameBytes: boot.limits?.transport.max_frame_bytes,
          socketFactory: gateway ? undefined : host.socketFactory,
          gateway,
          onReauth: async (signal) => {
            try {
              return (await refreshClient(client, secret, credentials.runtimeSurface, signal)).url;
            } catch (error) {
              if (gateway && !signal.aborted && owner.current === client) {
                if (isBootstrapAuthRequired(error)) signInAgain();
                else if (error instanceof WebUIContractError) showGatewayError(error);
              }
              return null;
            }
          },
        });
        secretRef.current = secret;
        owner.current = client;
        client.connect();
        setState({ status: "ready", client, ...credentials,
          token: gateway ? { ...gateway, token: credentials.token } : credentials.token,
          modelName: boot.model_name ?? null, ingressLimits: boot.limits ?? null });
      } catch (error) {
        if (generation !== attempt.current) return;
        if (isBootstrapAuthRequired(error)) {
          clearGatewayCaches(scope);
          if (onAuthRejected) onAuthRejected();
          else setState({ status: "auth" });
        } else {
          showGatewayError(error);
        }
      }
    })();
  }, [baseUrl, closeGateway, prefetchChat, refreshClient, scope, showGatewayError, signInAgain]);

  useEffect(() => {
    if (scope) {
      consumeUrlBootstrapSecret();
      bootstrapWithSecret(loadSavedSecret(scope));
      return;
    }
    const prefetched = takePrefetchedBootstrap();
    if (prefetched) bootstrapWithSecret(prefetched.secret, undefined, prefetched.promise);
    else bootstrapWithSecret(consumeUrlBootstrapSecret() || loadSavedSecret());

    const handleHashChange = () => {
      const secret = consumeUrlBootstrapSecret();
      if (secret) bootstrapWithSecret(secret);
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, [bootstrapWithSecret, scope]);

  useLayoutEffect(() => () => {
    ++attempt.current;
    closeGateway();
  }, [closeGateway]);

  const client = state.status === "ready" ? state.client : null;
  const expiresAt = state.status === "ready" ? state.tokenExpiresAt : null;
  const runtimeSurface = state.status === "ready" ? state.runtimeSurface : "browser";
  useEffect(() => {
    if (!client || expiresAt === null) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        await refreshClient(client, secretRef.current, runtimeSurface, controller.signal);
      } catch (error) {
        if (controller.signal.aborted || owner.current !== client) return;
        if (isBootstrapAuthRequired(error)) signInAgain();
        else if (client.gateway && error instanceof WebUIContractError) showGatewayError(error);
      }
    }, tokenRefreshDelayMs(expiresAt));
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [client, expiresAt, refreshClient, runtimeSurface, showGatewayError, signInAgain]);

  const changeModelName = useCallback((modelName: string | null) => {
    setState((current) => current.status === "ready" ? { ...current, modelName } : current);
  }, []);

  const logout = useCallback(() => {
    ++attempt.current;
    clearSavedSecret(scope);
    signInAgain();
  }, [scope, signInAgain]);

  const retry = useCallback(() => bootstrapWithSecret(loadSavedSecret(scope)), [bootstrapWithSecret, scope]);

  const restartEngine = useCallback(async () => {
    const host = createRuntimeHost(runtimeSurface);
    if (!client || !host.restartEngine) throw new Error("native engine restart is unavailable");
    const secret = secretRef.current;
    rememberRestartRoute(scope);
    try {
      window.localStorage.setItem(gatewayStorageKey(RESTART_STARTED_KEY, scope), String(Date.now()));
    } catch {
      // ignore storage errors
    }
    try {
      await host.restartEngine();
      return (await refreshClient(client, secret, runtimeSurface)).token;
    } finally {
      try {
        window.localStorage.removeItem(gatewayStorageKey(RESTART_STARTED_KEY, scope));
        window.localStorage.removeItem(gatewayStorageKey(RESTART_ROUTE_KEY, scope));
      } catch {
        // ignore storage errors
      }
    }
  }, [client, refreshClient, runtimeSurface, scope]);

  return { state, bootstrapWithSecret, changeModelName, logout, restartEngine, retry };
}
