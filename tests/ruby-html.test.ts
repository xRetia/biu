import { describe, expect, it } from "vitest";

import { escapeHtml, sanitizeRubyHtml } from "@/common/utils/ruby-html";

describe("假名注音 HTML 安全处理", () => {
  it("保留合法的 ruby/rt/rp 标签结构", () => {
    const html = "<ruby>心<rp>(</rp><rt>こころ</rt><rp>)</rp></ruby>";
    expect(sanitizeRubyHtml(html)).toBe(html);
  });

  it("把 kuroshiro 透传出的非 ruby 标签整体转义，消除可执行 HTML", () => {
    const raw = "<ruby>心<rp>(</rp><rt>こころ</rt><rp>)</rp></ruby><img src=x onerror=alert(1)>です";
    const out = sanitizeRubyHtml(raw);
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(out).toContain("<ruby>心");
  });

  it("非白名单标签（script/a/带属性标签）全部按纯文本转义", () => {
    const out = sanitizeRubyHtml('<a href="x" onclick="y">字</a><script>alert(1)</script>');
    expect(out).not.toContain("<a ");
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;a href=&quot;x&quot; onclick=&quot;y&quot;&gt;字&lt;/a&gt;");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("escapeHtml 转义五种基本特殊字符", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    expect(escapeHtml("普通歌词 123")).toBe("普通歌词 123");
  });
});
