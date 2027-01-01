import { describe, expect, it } from "vitest";

import { sanitizeImportedSettings } from "@/common/utils/settings-import";

describe("sanitizeImportedSettings", () => {
  it("rejects non-object payloads", () => {
    expect(() => sanitizeImportedSettings(null)).toThrow();
    expect(() => sanitizeImportedSettings([])).toThrow();
    expect(() => sanitizeImportedSettings("settings")).toThrow();
  });

  it("keeps valid fields and drops unknown or machine-local keys", () => {
    const result = sanitizeImportedSettings({
      themeMode: "dark",
      borderRadius: 12,
      hiddenMenuKeys: ["a", "b"],
      termsAcceptedVersion: 99,
      loginGuideCompleted: true,
      unknownKey: "x",
    });
    expect(result).toEqual({
      themeMode: "dark",
      borderRadius: 12,
      hiddenMenuKeys: ["a", "b"],
    });
  });

  it("drops fields with invalid types or enum values", () => {
    const result = sanitizeImportedSettings({
      themeMode: "rainbow",
      borderRadius: "8",
      autoStart: "yes",
      hiddenMenuKeys: ["ok", 1],
      fontFamily: 42,
      displayMode: "card",
    });
    expect(result).toEqual({ displayMode: "card" });
  });

  it("validates nested proxy and folded settings", () => {
    expect(
      sanitizeImportedSettings({
        proxySettings: { type: "http", host: "127.0.0.1", port: 7890, username: "u" },
      }),
    ).toEqual({ proxySettings: { type: "http", host: "127.0.0.1", port: 7890, username: "u" } });

    expect(sanitizeImportedSettings({ proxySettings: { type: "ftp", host: "x" } })).toEqual({});
    expect(sanitizeImportedSettings({ proxySettings: { type: "socks5", port: 70000 } })).toEqual({
      proxySettings: { type: "socks5" },
    });
    expect(sanitizeImportedSettings({ sideMenuCollectionFolded: { created: true } })).toEqual({});
    expect(sanitizeImportedSettings({ sideMenuCollectionFolded: { created: true, collected: false } })).toEqual({
      sideMenuCollectionFolded: { created: true, collected: false },
    });
  });
});
