import { useMemo, useSyncExternalStore } from "react";
import { gatewayStorageKey } from "./gateway-storage";

const PREFIX = "nanobot.webui.composerQueuedGuidance.v1:";
const subscribers = new Set<() => void>();
const temporary = new Set<string>();
let snapshot: ReadonlySet<string> | undefined;

function isStoredQueueKey(key: string) {
  return key.startsWith(PREFIX) || (key.startsWith("nanobot.gateway.") && key.includes(`.${PREFIX}`));
}

export function queuedPromptsStorageKey(key: string | null, scope?: string): string | null {
  const clean = key?.trim();
  return clean ? gatewayStorageKey(`${PREFIX}${clean}`, scope) : null;
}

function storedAndTemporaryKeys(): Set<string> {
  const keys = new Set(temporary);
  try {
    // A queue owns a key only while nonempty. Never load attachment payloads into the shell.
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && isStoredQueueKey(key)) keys.add(key);
    }
  } catch { /* Storage is optional. Same-page queue changes still work. */ }
  return keys;
}

const getSnapshot = () => snapshot ??= storedAndTemporaryKeys();

function setPresence(id: string, present: boolean) {
  const current = getSnapshot();
  if (current.has(id) === present) return;
  const next = new Set(current);
  if (present) next.add(id); else next.delete(id);
  snapshot = next;
  for (const notify of subscribers) notify();
}

export function publishStoredQueuePresence(storageKey: string, present: boolean) {
  setPresence(storageKey, present);
}

export function publishTemporaryQueuePresence(chatId: string, present: boolean, scope?: string) {
  const key = gatewayStorageKey(PREFIX + chatId, scope);
  if (present) temporary.add(key); else temporary.delete(key);
  setPresence(key, present);
}

function syncStorage(event: StorageEvent) {
  if (event.storageArea !== localStorage) return;
  if (event.key && isStoredQueueKey(event.key)) publishStoredQueuePresence(event.key, event.newValue !== null);
  else if (event.key === null) {
    snapshot = storedAndTemporaryKeys();
    for (const notify of subscribers) notify();
  }
}

function subscribe(notify: () => void) {
  if (!subscribers.size) window.addEventListener("storage", syncStorage);
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) {
      window.removeEventListener("storage", syncStorage);
      snapshot = undefined;
    }
  };
}

export function useQueuedGuidanceChatIds(scope?: string) {
  const keys = useSyncExternalStore(subscribe, getSnapshot);
  return useMemo(() => {
    const prefix = gatewayStorageKey(PREFIX, scope);
    return new Set([...keys].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)));
  }, [keys, scope]);
}
