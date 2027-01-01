const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch]);
}

function serializeSanitizedNode(node: Node, allowedTags: Set<string>): string {
  if (node.nodeType === 3) {
    return escapeHtml(node.textContent ?? "");
  }
  if (node.nodeType !== 1) {
    return "";
  }
  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (allowedTags.has(tag)) {
    let inner = "";
    element.childNodes.forEach(child => {
      inner += serializeSanitizedNode(child, allowedTags);
    });
    return `<${tag}>${inner}</${tag}>`;
  }
  return escapeHtml(element.outerHTML);
}

/** 只保留白名单标签（去掉属性），其余标签按纯文本转义；解析失败时整体转义。 */
function sanitizeHtmlTags(htmlString: string, allowedTags: string[]) {
  if (!htmlString) return "";
  const allowed = new Set(allowedTags);
  try {
    const doc = new DOMParser().parseFromString(htmlString, "text/html");
    let result = "";
    doc.body.childNodes.forEach(child => {
      result += serializeSanitizedNode(child, allowed);
    });
    return result;
  } catch {
    return escapeHtml(htmlString);
  }
}

/**
 * 搜索结果标题/联想词只保留 `<em>` 高亮标签，其余 HTML 一律转义，避免把上游返回的 HTML 直接插入 DOM。
 */
export function sanitizeHighlightHtml(htmlString: string) {
  return sanitizeHtmlTags(htmlString, ["em"]);
}

/**
 * 假名注音只允许 Rust 端生成的 `<ruby>` / `<rt>` / `<rp>` 标签，其余内容一律转义。
 */
export function sanitizeRubyHtml(htmlString: string) {
  return sanitizeHtmlTags(htmlString, ["ruby", "rt", "rp"]);
}

/**
 * 移除文本中的html标签，用于搜索结果标题处理的场景
 */
export function stripHtml(htmlString: string) {
  if (!htmlString) return "";

  if (/<[^>]+>/.test(htmlString)) {
    try {
      const doc = new DOMParser().parseFromString(htmlString, "text/html");
      return doc.body.textContent || "";
    } catch {
      let sanitized = htmlString;
      let prev;
      do {
        prev = sanitized;
        sanitized = sanitized.replace(/<[^>]+>/g, "");
      } while (sanitized !== prev);
      return sanitized;
    }
  }

  return htmlString;
}
