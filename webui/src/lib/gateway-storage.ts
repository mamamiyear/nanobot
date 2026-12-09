export function gatewayStorageKey(key: string, scope?: string): string {
  return scope ? `nanobot.gateway.${scope}.${key}` : key;
}
