import type { BotConfig, BotsConfig } from "../../bot-config";

declare const __NANOBOT_BOTS__: BotsConfig | null;

export const botsConfig = __NANOBOT_BOTS__;

export function configuredBot(id: string | null): BotConfig | undefined {
  return botsConfig?.bots.find((bot) => bot.id === (id ?? botsConfig.default));
}

export function botStorageScope(bot: BotConfig): string {
  return encodeURIComponent(JSON.stringify([bot.id, bot.apiBaseUrl]));
}
