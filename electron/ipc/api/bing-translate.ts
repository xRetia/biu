import got from "got";

const AUTH_URL = "https://edge.microsoft.com/translate/auth";
const API_URL = "https://api.cognitive.microsofttranslator.com/translate";
const TOKEN_MIN_TTL_MS = 5 * 60 * 1000;
const CHUNK_SIZE = 100;

interface BingTranslationResult {
  translations?: { text?: string }[];
}

let cachedToken: { expiresAt: number; token: string } | null = null;

function extractTokenExpiry(token: string): number {
  const payload = token.split(".")[1];
  if (payload) {
    try {
      const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: number };
      if (typeof parsed.exp === "number" && parsed.exp * 1000 > Date.now() + TOKEN_MIN_TTL_MS) {
        return parsed.exp * 1000 - 60 * 1000;
      }
    } catch {
      // 解析失败走默认 TTL
    }
  }
  return Date.now() + 8 * 60 * 1000;
}

async function getToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;

  const token = await got.get(AUTH_URL, { timeout: { request: 10000 }, retry: { limit: 3 } }).text();
  cachedToken = { expiresAt: extractTokenExpiry(token), token };

  return token;
}

async function translateChunk(chunk: string[], token: string): Promise<BingTranslationResult[]> {
  return got
    .post(API_URL, {
      headers: { authorization: `Bearer ${token}` },
      json: chunk.map(text => ({ Text: text })),
      retry: { limit: 2 },
      searchParams: { "api-version": "3.0", to: "zh-Hans" },
      timeout: { request: 15000 },
    })
    .json<BingTranslationResult[]>();
}

/**
 * 使用 Bing（Edge 免费翻译接口，无需密钥）将文本批量翻译为简体中文。
 * 单次请求最多 100 条文本，超出部分分块请求；token 失效时刷新重试一次。
 */
export async function translateTextsToZh(texts: string[]): Promise<string[]> {
  const results: string[] = [];

  for (let start = 0; start < texts.length; start += CHUNK_SIZE) {
    const chunk = texts.slice(start, start + CHUNK_SIZE);
    let responses: BingTranslationResult[];

    try {
      responses = await translateChunk(chunk, await getToken());
    } catch (error) {
      console.warn("[translate] 翻译请求失败，刷新 token 重试：", error instanceof Error ? error.message : error);
      cachedToken = null;
      responses = await translateChunk(chunk, await getToken());
    }

    for (const response of responses) {
      results.push(response.translations?.[0]?.text ?? "");
    }
  }

  if (results.length !== texts.length) {
    throw new Error(`翻译结果数量不匹配：期望 ${texts.length}，实际 ${results.length}`);
  }

  return results;
}
