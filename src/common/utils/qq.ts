export type QqGroupTarget = {
  kind: "number" | "link";
  value: string;
  openUrl: string;
  label: string;
};

export interface QqJoinResult {
  status: string;
  message?: string;
}

/** 解析 QQ 群号或加群链接；群号使用 QQ 客户端 URL Scheme，无需自建服务器 */
export function parseQqGroupTarget(input?: string): QqGroupTarget | null {
  const value = input?.trim();
  if (!value) return null;

  if (/^\d{5,12}$/.test(value)) {
    return {
      kind: "number",
      value,
      openUrl: `mqqapi://card/show_pslcard?src_type=internal&version=1&uin=${value}&card_type=group&source=qrcode`,
      label: `QQ 群 ${value}`,
    };
  }

  if (/^(https?:\/\/|mqqapi:\/\/)/i.test(value)) {
    return { kind: "link", value, openUrl: value, label: value };
  }

  return null;
}

/** 生成 QQ 官方分享页地址，用于把收藏夹链接分享给 QQ 好友或群 */
export function buildQqShareUrl({
  url,
  title,
  description,
  image,
}: {
  url: string;
  title?: string;
  description?: string;
  image?: string;
}): string {
  const params = new URLSearchParams({
    url,
    title: title ?? "",
    desc: description ?? "",
    summary: description ?? "",
    pics: image ?? "",
    source: "Biu",
  });
  return `https://connect.qq.com/widget/shareqq/index.html?${params.toString()}`;
}

/** 打开 QQ 群聊：已安装 QQ 直接唤起，未安装时由 Rust 侧自动下载并启动官方安装包 */
export async function openQqGroup(input?: string): Promise<QqJoinResult | null> {
  const target = parseQqGroupTarget(input);
  if (!target) return null;
  try {
    if (window.electron.joinQqGroup) {
      return await window.electron.joinQqGroup(target.openUrl);
    }
    const opened = await window.electron.openExternal(target.openUrl);
    return opened ? { status: "opened" } : null;
  } catch {
    return null;
  }
}
