import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: () => true,
}));

import { invoke } from "@tauri-apps/api/core";

const invokeMock = vi.mocked(invoke);

function tokenHtml(ig: string, key: string, token: string) {
  return `<html data-iid="translator.5023"><script>IG:"${ig}"; params_AbusePreventionHelper = [${key},"${token}",3600000];</script></html>`;
}

function okBody(text: string) {
  return { status: 200, headers: [], body: JSON.stringify([{ translations: [{ text }] }]) };
}

async function loadTranslator() {
  const mod = await import("@/tauri/translate");
  return mod.translateTextsToZh;
}

beforeEach(() => {
  vi.resetModules();
  invokeMock.mockReset();
});

describe("Bing 歌词机器翻译", () => {
  test("按换行拼接批量请求并 trim 行尾空格，空行不发送且保持入参下标对齐", async () => {
    const postBodies: URLSearchParams[] = [];
    const urls: string[] = [];
    invokeMock.mockImplementation(async (_cmd, args) => {
      const req = (args as { request: { method: string; url: string; body?: string } }).request;
      urls.push(req.url);
      if (req.url.endsWith("/translator")) {
        return { status: 200, headers: [], body: tokenHtml("ABCDEF0123456789", "1798600000000", "tok-1") };
      }
      postBodies.push(new URLSearchParams(req.body));
      return okBody("快 快  \n讨厌 讨厌  ");
    });

    const translate = await loadTranslator();
    const result = await translate(["早い早い", "", "   ", "憎い憎い"]);

    expect(result).toEqual(["快 快", "", "", "讨厌 讨厌"]);
    expect(urls[0]).toBe("https://cn.bing.com/translator");
    expect(urls.every(url => !url.includes("edge.microsoft.com"))).toBe(true);
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].get("text")).toBe("早い早い\n憎い憎い");
    expect(postBodies[0].get("fromLang")).toBe("auto-detect");
    expect(postBodies[0].get("to")).toBe("zh-Hans");
    expect(postBodies[0].get("key")).toBe("1798600000000");
    expect(postBodies[0].get("token")).toBe("tok-1");
  });

  test("译文行数与原文不一致时回退逐行翻译，保证时间戳一一对应", async () => {
    let batchAttempted = false;
    invokeMock.mockImplementation(async (_cmd, args) => {
      const req = (args as { request: { url: string; body?: string } }).request;
      if (req.url.endsWith("/translator")) {
        return { status: 200, headers: [], body: tokenHtml("ABCDEF0123456789", "1798600000000", "tok-1") };
      }
      const params = new URLSearchParams(req.body);
      const text = params.get("text") ?? "";
      if (text.includes("\n")) {
        batchAttempted = true;
        return okBody("合并后只剩一行译文");
      }
      if (text === "あぁ 遠い夢を追いかけてさ") return okBody("啊啊 追逐遥远的梦想吧");
      if (text === "早い早い早い早い") return okBody("快 快 快 快");
      return okBody("追不上啊");
    });

    const translate = await loadTranslator();
    const result = await translate(["あぁ 遠い夢を追いかけてさ", "早い早い早い早い", "追いつけないよ"]);

    expect(batchAttempted).toBe(true);
    expect(result).toEqual(["啊啊 追逐遥远的梦想吧", "快 快 快 快", "追不上啊"]);
  });

  test("请求返回错误时刷新令牌重试，成功后令牌在有效期内复用", async () => {
    let tokenPageFetches = 0;
    let postCount = 0;
    invokeMock.mockImplementation(async (_cmd, args) => {
      const req = (args as { request: { url: string; body?: string } }).request;
      if (req.url.endsWith("/translator")) {
        tokenPageFetches += 1;
        return {
          status: 200,
          headers: [],
          body: tokenHtml("ABCDEF0123456789", "1798600000000", `tok-${tokenPageFetches}`),
        };
      }
      postCount += 1;
      const token = new URLSearchParams(req.body).get("token");
      if (token === "tok-1") return { status: 500, headers: [], body: "" };
      return okBody("你好世界");
    });

    const translate = await loadTranslator();
    expect(await translate(["Hello world"])).toEqual(["你好世界"]);
    expect(tokenPageFetches).toBe(2);

    expect(await translate(["Hello again"])).toEqual(["你好世界"]);
    expect(tokenPageFetches).toBe(2);
    expect(postCount).toBe(3);
  });

  test("全部翻译请求持续失败时抛出错误，由上层兜底为空译文", async () => {
    invokeMock.mockImplementation(async (_cmd, args) => {
      const req = (args as { request: { url: string } }).request;
      if (req.url.endsWith("/translator")) {
        return { status: 200, headers: [], body: tokenHtml("ABCDEF0123456789", "1798600000000", "tok-1") };
      }
      return { status: 500, headers: [], body: "" };
    });

    const translate = await loadTranslator();
    await expect(translate(["Hello", "World"])).rejects.toThrow();
  });

  test("空输入或全空白输入直接返回，不发请求", async () => {
    const translate = await loadTranslator();
    expect(await translate([])).toEqual([]);
    expect(await translate(["", "  "])).toEqual(["", ""]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  test("预热令牌后正式翻译直接复用，不再重复拉令牌页", async () => {
    let tokenFetches = 0;
    invokeMock.mockImplementation(async (_cmd, args) => {
      const req = (args as { request: { url: string } }).request;
      if (req.url.endsWith("/translator")) {
        tokenFetches += 1;
        return { status: 200, headers: [], body: tokenHtml("ABCDEF0123456789", "1798600000000", "tok-1") };
      }
      return okBody("你好");
    });

    const mod = await import("@/tauri/translate");
    mod.warmupTranslationToken();
    await new Promise(r => setTimeout(r, 10));
    expect(tokenFetches).toBe(1);

    expect(await mod.translateTextsToZh(["hi"])).toEqual(["你好"]);
    expect(tokenFetches).toBe(1);
  });
});
