import got from "got";

// 微软现行免费翻译接口（2026-08 起旧 JWT 流程 /translate/auth 已废弃，此端点无需鉴权）
const TRANSLATE_URL = "https://edge.microsoft.com/translate/translatetext";
const MAX_ITEMS = 20;
const MAX_CHARS = 3000;

interface TranslateTextResponseItem {
  translations?: { text?: string }[];
}

function splitChunks(texts: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;

  for (const text of texts) {
    if (current.length >= MAX_ITEMS || (current.length && chars + text.length > MAX_CHARS)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += text.length;
  }
  if (current.length) chunks.push(current);

  return chunks;
}

/**
 * 使用微软免费翻译接口将文本批量翻译为简体中文，按传入顺序返回译文。
 */
export async function translateTextsToZh(texts: string[]): Promise<string[]> {
  const results: string[] = [];

  for (const chunk of splitChunks(texts)) {
    const responses = await got
      .post(TRANSLATE_URL, {
        json: chunk,
        retry: { limit: 3 },
        searchParams: { from: "", to: "zh-Hans", isEnterpriseClient: "false" },
        timeout: { request: 15000 },
      })
      .json<TranslateTextResponseItem[]>();

    if (!Array.isArray(responses) || responses.length !== chunk.length) {
      throw new Error(`翻译结果数量不匹配：期望 ${chunk.length}，实际 ${responses?.length ?? 0}`);
    }

    for (const response of responses) {
      results.push(response.translations?.[0]?.text ?? "");
    }
  }

  return results;
}
