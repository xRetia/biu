import { describe, expect, it } from "vitest";

import {
  BACKUP_SERVER_HOST,
  detectServerChoice,
  OFFICIAL_SERVER_HOST,
  serverHostForChoice,
  serverPortForChoice,
} from "@/components/syncplay-modal/server-choice";

describe("一起听服务器选择", () => {
  it("预设服务器识别为 official/backup，其他邀请来源保留为 custom", () => {
    expect(detectServerChoice(OFFICIAL_SERVER_HOST)).toBe("official");
    expect(detectServerChoice(BACKUP_SERVER_HOST)).toBe("backup");
    expect(detectServerChoice("syncplay.pl")).toBe("custom");
    expect(detectServerChoice("frp-art.com")).toBe("custom");
  });

  it("邀请服务器重试时使用邀请里的 host 与 port，而不是回落到官方服", () => {
    expect(serverHostForChoice("custom", "syncplay.pl")).toBe("syncplay.pl");
    expect(serverHostForChoice("custom", "frp-art.com")).toBe("frp-art.com");
    expect(serverPortForChoice("custom", 43733)).toBe(43733);
    expect(serverHostForChoice("official", "syncplay.pl")).toBe(OFFICIAL_SERVER_HOST);
    expect(serverPortForChoice("official", 43733)).toBe(443);
    expect(serverHostForChoice("backup", "syncplay.pl")).toBe(BACKUP_SERVER_HOST);
  });

  it("自定义地址为空时不回落到官方服", () => {
    expect(serverHostForChoice("custom", "")).toBe("");
    expect(serverHostForChoice("custom", "   ")).toBe("");
  });
});
