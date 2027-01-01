import { defaultAppSettings } from "@shared/settings/app-settings";

const IMPORT_SKIPPED_KEYS = new Set<keyof AppSettings>(["termsAcceptedVersion", "loginGuideCompleted"]);

const SETTING_ENUMS: Partial<Record<keyof AppSettings, readonly string[]>> = {
  audioQuality: ["auto", "lossless", "high", "medium", "low"],
  closeWindowOption: ["hide", "exit"],
  displayMode: ["card", "list", "compact"],
  themeMode: ["system", "light", "dark"],
  desktopLyricsLineMode: ["single", "double"],
};

const PROXY_TYPES: readonly ProxySettings["type"][] = ["none", "http", "socks4", "socks5"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeProxySettings(value: unknown): ProxySettings | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.type !== "string" || !PROXY_TYPES.includes(value.type as ProxySettings["type"])) {
    return undefined;
  }
  const proxy: ProxySettings = { type: value.type as ProxySettings["type"] };
  if (typeof value.host === "string") proxy.host = value.host;
  if (typeof value.username === "string") proxy.username = value.username;
  if (typeof value.password === "string") proxy.password = value.password;
  if (typeof value.port === "number" && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535) {
    proxy.port = value.port;
  }
  return proxy;
}

function sanitizeFolded(value: unknown): AppSettings["sideMenuCollectionFolded"] | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.created !== "boolean" || typeof value.collected !== "boolean") return undefined;
  return { created: value.created, collected: value.collected };
}

/**
 * 校验并筛选导入的配置文件：只接受默认设置里存在的字段，逐项校验类型/枚举，
 * 丢弃非法字段；条款与首次登录引导状态只属于本机，不随导入覆盖。
 */
export function sanitizeImportedSettings(raw: unknown): Partial<AppSettings> {
  if (!isRecord(raw)) throw new Error("配置格式不正确");
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(defaultAppSettings) as (keyof AppSettings)[]) {
    if (IMPORT_SKIPPED_KEYS.has(key)) continue;
    const value = raw[key];
    if (value === undefined) continue;
    if (key === "proxySettings") {
      const proxy = sanitizeProxySettings(value);
      if (proxy) result.proxySettings = proxy;
      continue;
    }
    if (key === "sideMenuCollectionFolded") {
      const folded = sanitizeFolded(value);
      if (folded) result.sideMenuCollectionFolded = folded;
      continue;
    }
    const allowed = SETTING_ENUMS[key];
    if (allowed) {
      if (typeof value === "string" && allowed.includes(value)) result[key] = value;
      continue;
    }
    const fallback = defaultAppSettings[key];
    if (typeof fallback === "boolean") {
      if (typeof value === "boolean") result[key] = value;
    } else if (typeof fallback === "number") {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) result[key] = value;
    } else if (Array.isArray(fallback)) {
      if (Array.isArray(value) && value.every(item => typeof item === "string")) result[key] = value;
    } else if (typeof fallback === "string") {
      if (typeof value === "string") result[key] = value;
    }
  }
  return result as Partial<AppSettings>;
}
