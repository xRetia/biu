import { invoke } from "@tauri-apps/api/core";

interface RawHttpResponse {
  status: number;
  body: string;
}

interface BingTokenInfo {
  baseUrl: string;
  ig: string;
  iid: string;
  key: string;
  token: string;
  expiresAt: number;
}

interface BingTranslateResponseItem {
  translations?: Array<{ text?: string }>;
  statusCode?: number;
}

interface PendingText {
  index: number;
  text: string;
}

/** Bing 翻译接口会拒绝带 Edg/ 标识的 UA（403 空响应），这里用普通 Chrome UA */
const BING_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BING_BASE_URLS = ["https://cn.bing.com", "https://www.bing.com"];
const TOKEN_TIMEOUT_MS = 10_000;
const TRANSLATE_TIMEOUT_MS = 15_000;
const CHUNK_MAX_ITEMS = 25;
const CHUNK_MAX_CHARS = 2000;
const CHUNK_CONCURRENCY = 3;
const LINE_CONCURRENCY = 4;

class ChunkLineMismatchError extends Error {}

let cachedToken: BingTokenInfo | null = null;
let pendingTokenPromise: Promise<BingTokenInfo> | null = null;

function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时`)), ms);
    task.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function requestText(url: string, method: "GET" | "POST", headers: Array<[string, string]>, body?: string) {
  const response = await invoke<RawHttpResponse>("http_request", {
    request: { method, url, headers, body: body ?? null, skip_cookies: true },
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}`);
  }

  return response.body;
}

function parseBingTokenPage(html: string, baseUrl: string): BingTokenInfo | null {
  const ig = html.match(/\bIG\s*:\s*"([A-Fa-f0-9]+)"/)?.[1] ?? html.match(/"IG"\s*:\s*"([A-Fa-f0-9]+)"/)?.[1];
  const abuse = html.match(/params_AbusePreventionHelper\s*=\s*\[\s*(\d+)\s*,\s*"([^"]+)"\s*,\s*(\d+)\s*\]/);
  if (!ig || !abuse) return null;

  const iid = html.match(/data-iid="(translator\.\d+)"/)?.[1] ?? "translator.5023";
  const ttl = Math.max(Number(abuse[3]) || 3_600_000, 120_000);

  return {
    baseUrl,
    ig,
    iid,
    key: abuse[1],
    token: abuse[2],
    expiresAt: Date.now() + Math.min(ttl - 60_000, 30 * 60_000),
  };
}

async function loadBingToken(): Promise<BingTokenInfo> {
  let lastError: unknown = null;

  for (const baseUrl of BING_BASE_URLS) {
    try {
      const html = await withTimeout(
        requestText(`${baseUrl}/translator`, "GET", [
          ["User-Agent", BING_USER_AGENT],
          ["Accept", "text/html"],
        ]),
        TOKEN_TIMEOUT_MS,
        "获取翻译令牌",
      );
      const info = parseBingTokenPage(html, baseUrl);
      if (info) return info;
      lastError = new Error("翻译令牌解析失败");
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("获取翻译令牌失败");
}

function getBingToken(forceRefresh = false): Promise<BingTokenInfo> {
  if (!forceRefresh && cachedToken && cachedToken.expiresAt > Date.now()) {
    return Promise.resolve(cachedToken);
  }
  if (!pendingTokenPromise) {
    pendingTokenPromise = loadBingToken()
      .then(info => {
        cachedToken = info;
        return info;
      })
      .finally(() => {
        pendingTokenPromise = null;
      });
  }

  return pendingTokenPromise;
}

async function requestTranslation(texts: string[], token: BingTokenInfo): Promise<string[]> {
  const params = new URLSearchParams();
  params.set("fromLang", "auto-detect");
  params.set("text", texts.join("\n"));
  params.set("to", "zh-Hans");
  params.set("token", token.token);
  params.set("key", token.key);

  const url = `${token.baseUrl}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(token.ig)}&IID=${encodeURIComponent(token.iid)}`;
  const raw = await withTimeout(
    requestText(
      url,
      "POST",
      [
        ["Content-Type", "application/x-www-form-urlencoded"],
        ["User-Agent", BING_USER_AGENT],
        ["Referer", `${token.baseUrl}/translator`],
      ],
      params.toString(),
    ),
    TRANSLATE_TIMEOUT_MS,
    "翻译请求",
  );

  const data = JSON.parse(raw) as unknown;
  if (!Array.isArray(data) || data.some(item => (item as BingTranslateResponseItem)?.statusCode !== undefined)) {
    throw new Error("翻译接口返回错误");
  }

  const text = (data[0] as BingTranslateResponseItem | undefined)?.translations?.[0]?.text;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("翻译结果为空");
  }

  // Bing 译文每行末尾常带两个空格的 Markdown 换行符，统一 trim 掉
  const parts = text.split(/\r?\n/).map(part => part.trim());
  if (texts.length === 1) return [parts.join(" ").trim() || text.trim()];
  if (parts.length !== texts.length) {
    throw new ChunkLineMismatchError(`译文行数不匹配：期望 ${texts.length}，实际 ${parts.length}`);
  }

  return parts;
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(items[index]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

  return results;
}

function translateLinesIndividually(texts: string[], token: BingTokenInfo): Promise<string[]> {
  return mapWithConcurrency(texts, LINE_CONCURRENCY, async text => {
    try {
      const [translated] = await requestTranslation([text], token);
      return translated?.trim() || "";
    } catch {
      return "";
    }
  });
}

/** 提前拉取/预热翻译令牌（不发起翻译）：与搜歌词并行跑，省掉正式翻译前串行取令牌的等待 */
export function warmupTranslationToken(): void {
  void getBingToken().catch(() => {});
}

/**
 * 行对齐兜底：行数不一致时先二分递归（把合并问题收敛到小分组），
 * 只有小分组仍对不上才逐行请求，避免整批几十行全拆成单行请求把速度拖慢。
 */
async function translateAlignedGroup(
  texts: string[],
  getToken: () => BingTokenInfo,
  recordError: (error: unknown) => void,
): Promise<string[]> {
  try {
    return await requestTranslation(texts, getToken());
  } catch (error) {
    recordError(error);
    if (error instanceof ChunkLineMismatchError && texts.length > 1) {
      const mid = Math.ceil(texts.length / 2);
      const [left, right] = await Promise.all([
        translateAlignedGroup(texts.slice(0, mid), getToken, recordError),
        translateAlignedGroup(texts.slice(mid), getToken, recordError),
      ]);
      return [...left, ...right];
    }

    return translateLinesIndividually(texts, getToken());
  }
}

/**
 * 通过 Bing 网页翻译协议把文本批量译成简体中文，返回与入参等长、按下标一一对应的数组。
 * 相邻行用换行拼接并发请求；若模型译文行数与原文不一致则二分回退保证歌词时间戳对齐。
 */
export async function translateTextsToZh(texts: string[]): Promise<string[]> {
  if (!Array.isArray(texts) || !texts.length) return [];

  const results = new Array<string>(texts.length).fill("");
  const active: PendingText[] = texts
    .map((text, index) => ({ index, text: typeof text === "string" ? text.trim() : "" }))
    .filter(item => item.text);
  if (!active.length) return results;

  let token = await getBingToken();

  const chunks: PendingText[][] = [];
  let current: PendingText[] = [];
  let currentChars = 0;
  for (const item of active) {
    if (current.length >= CHUNK_MAX_ITEMS || (current.length && currentChars + item.text.length > CHUNK_MAX_CHARS)) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(item);
    currentChars += item.text.length;
  }
  if (current.length) chunks.push(current);

  let lastError: unknown = null;

  const translateChunk = async (chunk: PendingText[]): Promise<boolean> => {
    const sourceTexts = chunk.map(item => item.text);
    const apply = (translated: string[]) => {
      chunk.forEach((item, i) => {
        results[item.index] = (translated[i] ?? "").trim();
      });
    };
    const recordError = (error: unknown) => {
      lastError = error;
    };

    try {
      apply(await requestTranslation(sourceTexts, token));
      return true;
    } catch (error) {
      lastError = error;
    }

    if (!(lastError instanceof ChunkLineMismatchError)) {
      try {
        token = await getBingToken(true);
        apply(await requestTranslation(sourceTexts, token));
        return true;
      } catch (error) {
        lastError = error;
      }
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const lines = await translateAlignedGroup(sourceTexts, () => token, recordError);
      if (lines.some(Boolean)) {
        apply(lines);
        return true;
      }
      try {
        token = await getBingToken(true);
      } catch (error) {
        lastError = error;
        break;
      }
    }

    return false;
  };

  const chunkResults = await mapWithConcurrency(chunks, CHUNK_CONCURRENCY, translateChunk);
  if (chunkResults.every(ok => !ok)) {
    throw lastError instanceof Error ? lastError : new Error("歌词翻译失败");
  }

  return results;
}
