import { describe, expect, it } from "vitest";

import { sanitizeHighlightHtml, sanitizeRubyHtml } from "@/common/utils/str";

describe("sanitizeHighlightHtml", () => {
  it("keeps only <em> highlight tags without attributes", () => {
    expect(sanitizeHighlightHtml('<em class="keyword">夜曲</em> - 周杰伦')).toBe("<em>夜曲</em> - 周杰伦");
  });

  it("escapes every other html tag", () => {
    const img = sanitizeHighlightHtml("<img src=x onerror=alert(1)>歌");
    expect(img).not.toContain("<img");
    expect(img).toContain("&lt;img");
    expect(img).toContain("歌");
    expect(sanitizeHighlightHtml('<em onclick="x">a</em><script>alert(1)</script>')).toBe(
      "<em>a</em>&lt;script&gt;alert(1)&lt;/script&gt;",
    );
  });

  it("decodes entities once instead of double escaping", () => {
    expect(sanitizeHighlightHtml("<em>A &amp; B</em>")).toBe("<em>A &amp; B</em>");
  });

  it("escapes text entities and quotes", () => {
    expect(sanitizeHighlightHtml(`A & B < "c" 'd'`)).toBe("A &amp; B &lt; &quot;c&quot; &#39;d&#39;");
  });

  it("balances unclosed and stray em tags", () => {
    expect(sanitizeHighlightHtml("<em>未闭合")).toBe("<em>未闭合</em>");
    expect(sanitizeHighlightHtml("多余</em>闭合")).toBe("多余闭合");
    expect(sanitizeHighlightHtml("<em>a<em>b</em>")).toBe("<em>a<em>b</em></em>");
  });

  it("returns empty string for empty input", () => {
    expect(sanitizeHighlightHtml("")).toBe("");
  });
});

describe("sanitizeRubyHtml", () => {
  it("keeps generated ruby markup intact", () => {
    const html = "<ruby>心<rp>(</rp><rt>こころ</rt><rp>)</rp></ruby>の<ruby>音<rp>(</rp><rt>おと</rt><rp>)</rp></ruby>";
    expect(sanitizeRubyHtml(html)).toBe(html);
  });

  it("keeps escaped entities from Rust without double escaping", () => {
    expect(sanitizeRubyHtml("A &amp; B")).toBe("A &amp; B");
  });

  it("strips attributes and escapes disallowed tags", () => {
    const sanitized = sanitizeRubyHtml('<ruby onclick="alert(1)">心<rt>こころ</rt></ruby><img src=x onerror=alert(1)>');
    expect(sanitized).toBe("<ruby>心<rt>こころ</rt></ruby>&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;");
  });
});
