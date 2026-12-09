import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { NOTIFICATION_OPEN_EVENT, notificationChatUrl, reconcileNotificationPermission, showBrowserNotification, taskNoticeKey } from "@/lib/browser-notifications";
import type { NanobotClient } from "@/lib/nanobot-client";
import { notificationExcerpt, notificationTitleExcerpt } from "@/lib/notification-excerpt";

import { botsConfig, configuredBot } from "@/lib/bots";
import { webuiEntryUrl } from "@/lib/webui-path";

export function BrowserNotifications({ client, botId }: { client: Pick<NanobotClient, "onTaskNotice" | "readTurnReply" | "readTurnPrompt">; botId?: string }) {
  const { t } = useTranslation();
  useEffect(() => client.onTaskNotice((notice) => {
    const key = taskNoticeKey(notice);
    if (!key) return;
    const event = notice.event;
    const outcome = event.event === "turn_end"
      ? event.outcome === "failed" ? "failed" : event.outcome === "interrupted" ? "interrupted" : "completed"
      : event.status === "failed" ? "failed" : "interrupted";
    const turnId = event.event === "turn_end" && outcome === "completed" ? event.turn_id : undefined;
    void showBrowserNotification(t(`settings.notifications.${outcome}`), {
      key: botId ? JSON.stringify([botId, key]) : key,
      url: notificationChatUrl(event.chat_id, notice.temporary, notice.sessionKey, botId),
      readPreview: turnId ? () => ({
        title: notificationTitleExcerpt(client.readTurnPrompt(event.chat_id, turnId)),
        body: notificationExcerpt(client.readTurnReply(event.chat_id, turnId)),
      }) : undefined,
    });
  }), [botId, client, t]);
  return null;
}

// Permission and click ownership survives authentication and route transitions.
export function useBrowserNotificationLifecycle() {
  useEffect(() => {
    reconcileNotificationPermission();
    window.addEventListener("focus", reconcileNotificationPermission);
    document.addEventListener("visibilitychange", reconcileNotificationPermission);
    return () => {
      window.removeEventListener("focus", reconcileNotificationPermission);
      document.removeEventListener("visibilitychange", reconcileNotificationPermission);
    };
  }, []);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const navigate = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: string; url?: unknown } | null;
      if (event.source !== navigator.serviceWorker.controller || data?.type !== "nanobot:notification-click" || typeof data.url !== "string") return;
      let url: URL;
      try { url = new URL(data.url); } catch { return; }
      const entry = webuiEntryUrl();
      if (url.origin !== entry.origin || url.username || url.password || url.pathname !== entry.pathname) return;
      const chat = /^#\/(?:chat|temporary)\/[^?]+$/.test(url.hash);
      if (!chat
        && url.hash !== "#/settings?section=notifications"
        && url.hash !== "#/settings?section=appearance") return;
      if (url.search) {
        const botId = url.searchParams.get("bot");
        if (!chat || !botId || url.searchParams.size !== 1 || !configuredBot(botId)) return;
        const currentId = new URLSearchParams(window.location.search).get("bot") ?? botsConfig?.default;
        if (botId !== currentId) {
          window.location.assign(url.href);
          return;
        }
      } else if (chat && botsConfig) return;
      window.location.hash = url.hash;
      window.dispatchEvent(new Event(NOTIFICATION_OPEN_EVENT));
    };
    navigator.serviceWorker.addEventListener("message", navigate);
    return () => navigator.serviceWorker.removeEventListener("message", navigate);
  }, []);
}
