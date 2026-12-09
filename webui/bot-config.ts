export interface BotConfig {
  id: string;
  name: string;
  apiBaseUrl: string;
  iconUrl?: string;
}

export interface BotsConfig {
  default: string;
  bots: BotConfig[];
}

function invalid(field: string, message: string): never {
  throw new Error(`VITE_NANOBOT_BOTS${field ? `.${field}` : ""} ${message}`);
}

function record(value: unknown, field: string, keys: string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(field, "must be an object");
  }
  const data = value as Record<string, unknown>;
  for (const key of Object.keys(data)) {
    if (!keys.includes(key)) invalid(field ? `${field}.${key}` : key, "is not a supported field");
  }
  return data;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) invalid(field, "must be a non-empty string");
  return value.trim();
}

function httpUrl(value: unknown, field: string): URL {
  const raw = requiredText(value, field);
  const authority = /^https?:\/\/([^/?#\\\s]+)/i.exec(raw)?.[1];
  if (authority && !authority.includes("@") && !/[\\\s]/.test(raw)) {
    try {
      return new URL(raw);
    } catch {
      // Report the field without echoing its value.
    }
  }
  return invalid(field, "must be an absolute HTTP(S) URL without credentials");
}

export function parseBotsConfig(raw: string | undefined): BotsConfig | null {
  if (raw === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    invalid("", "must be valid JSON");
  }
  const data = record(value, "", ["default", "bots"]);
  if (!Array.isArray(data.bots) || data.bots.length === 0) invalid("bots", "must be a non-empty array");
  const ids = new Set<string>();
  const bots: BotConfig[] = data.bots.map((value: unknown, index) => {
    const field = `bots[${index}]`;
    const bot = record(value, field, ["id", "name", "apiBaseUrl", "iconUrl"]);
    const id = requiredText(bot.id, `${field}.id`);
    if (ids.has(id)) invalid(`${field}.id`, "must be unique");
    ids.add(id);
    const name = requiredText(bot.name, `${field}.name`);
    const api = httpUrl(bot.apiBaseUrl, `${field}.apiBaseUrl`);
    if (api.href.includes("?") || api.href.includes("#")) {
      invalid(`${field}.apiBaseUrl`, "must not contain a query or fragment");
    }
    const iconUrl = bot.iconUrl === undefined ? undefined : httpUrl(bot.iconUrl, `${field}.iconUrl`).href;
    return { id, name, apiBaseUrl: api.href.replace(/\/+$/, ""), ...(iconUrl === undefined ? {} : { iconUrl }) };
  });

  const defaultId = requiredText(data.default, "default");
  if (!ids.has(defaultId)) invalid("default", "must match an existing Bot id");
  return { default: defaultId, bots };
}
