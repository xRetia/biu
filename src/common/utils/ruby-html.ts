const RUBY_TAGS = new Set(["<ruby>", "</ruby>", "<rt>", "</rt>", "<rp>", "</rp>"]);

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, char => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/** 只保留 kuroshiro 生成的 ruby 标签，其余片段一律按文本转义，防止 innerHTML 注入 */
export function sanitizeRubyHtml(raw: string): string {
  return raw
    .split(/(<[^>]*>)/g)
    .map(part => (RUBY_TAGS.has(part) ? part : escapeHtml(part)))
    .join("");
}
