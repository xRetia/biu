import { afterEach, describe, expect, test, vi } from "vitest";

import { getAudioUrl, getDashUrl, isAudioSourceSupported, isUrlValid } from "@/common/utils/audio";
import { getAudioWebStreamUrl } from "@/service/audio-web-url";
import { getPlayerPlayurl } from "@/service/player-playurl";

vi.mock("@/service/player-playurl", () => ({ getPlayerPlayurl: vi.fn() }));
vi.mock("@/service/audio-web-url", () => ({ getAudioWebStreamUrl: vi.fn() }));
vi.mock("@/store/user", () => ({ useUser: { getState: () => ({}) } }));

const aac = { codecs: "mp4a.40.2", bandwidth: 180000, baseUrl: "https://cdn.test/aac" };
const dolby = { codecs: "ec-3", bandwidth: 768000, baseUrl: "https://cdn.test/dolby" };
const flac = { codecs: "fLaC", bandwidth: 2200000, baseUrl: "https://cdn.test/flac" };

const mockDash = (dash: object) => {
  vi.mocked(getPlayerPlayurl).mockResolvedValueOnce({ data: { dash } } as Awaited<ReturnType<typeof getPlayerPlayurl>>);
};

// tests/setup.ts 的 FakeAudio 默认不提供 canPlayType。
const original = Object.getOwnPropertyDescriptor(Audio.prototype, "canPlayType");
const support = (...codecs: string[]) => {
  Audio.prototype.canPlayType = type =>
    codecs.some(codec => type === `audio/mp4; codecs="${codec}"`) ? "probably" : "";
};

afterEach(() => {
  if (original) Object.defineProperty(Audio.prototype, "canPlayType", original);
  else Reflect.deleteProperty(Audio.prototype, "canPlayType");
  vi.clearAllMocks();
});

describe("DASH 音轨与 CDN 回退", () => {
  test("戒网：内核拒绝 E-AC-3 时直接选最高可播 AAC，缓存的杜比也不可复用", async () => {
    support("mp4a.40.2");
    mockDash({
      dolby: { audio: [dolby] },
      audio: [{ ...aac, bandwidth: 96000, baseUrl: "https://cdn.test/low" }, aac],
    });

    expect(isAudioSourceSupported({ isDolby: true })).toBe(false);
    const result = await getDashUrl("BV1Ye4y1f7kA", 808242611, "lossless");
    expect(result).toMatchObject({
      audioUrl: aac.baseUrl,
      isLossless: false,
      isDolby: false,
      fallbackSources: [{ audioUrl: "https://cdn.test/low" }],
    });
    expect(getPlayerPlayurl).toHaveBeenCalledTimes(1);
  });

  test("山海：优先 FLAC，主备去重后保留 AAC 和视频信息", async () => {
    support("fLaC", "mp4a.40.2");
    const backup = "https://backup.test/flac";
    mockDash({
      flac: { audio: { ...flac, backupUrl: [flac.baseUrl, backup, "https://extra.test/flac"] } },
      dolby: { audio: [dolby] },
      audio: [{ ...aac, backup_url: ["//backup.test/aac"] }],
      video: [{ width: 1920, height: 1080, backup_url: ["https://cdn.test/video"] }],
    });

    expect(isAudioSourceSupported({ isLossless: true })).toBe(true);
    const result = await getDashUrl("BV1La4y117Y7", 1405095194);
    expect(result).toMatchObject({
      audioUrl: flac.baseUrl,
      isLossless: true,
      audioCodecs: "flac",
      videoUrl: "https://cdn.test/video",
      videoResolution: "1920x1080",
      fallbackSources: [
        { audioUrl: backup, isLossless: true },
        { audioUrl: aac.baseUrl, isLossless: false, isDolby: false },
        { audioUrl: "https://backup.test/aac", isLossless: false },
      ],
    });
  });

  test("支持杜比时保留杜比，忽略无效主地址和跨音轨重复地址", async () => {
    support("ec-3", "mp4a.40.2");
    mockDash({
      flac: { audio: flac },
      dolby: { audio: [{ ...dolby, baseUrl: "file:///bad", backupUrl: [dolby.baseUrl] }] },
      audio: [{ ...aac, backupUrl: [dolby.baseUrl] }],
    });
    expect(await getDashUrl("BV", 1)).toMatchObject({
      audioUrl: dolby.baseUrl,
      isDolby: true,
      fallbackSources: [{ audioUrl: aac.baseUrl, isDolby: false }],
    });
  });

  test("无法探测时保留音轨，普通档音质偏好仍然生效", async () => {
    const dash = {
      flac: { audio: flac },
      dolby: { audio: [dolby] },
      audio: [
        { ...aac, baseUrl: "https://cdn.test/low", bandwidth: 64000 },
        aac,
        { ...aac, baseUrl: "https://cdn.test/mid", bandwidth: 128000 },
      ],
    };
    mockDash(dash);
    expect(await getDashUrl("BV", 1)).toMatchObject({
      audioUrl: flac.baseUrl,
      fallbackSources: [
        { audioUrl: dolby.baseUrl },
        { audioUrl: aac.baseUrl },
        { audioUrl: "https://cdn.test/mid" },
        { audioUrl: "https://cdn.test/low" },
      ],
    });
    for (const quality of ["high", "medium", "low"] as const) {
      mockDash(dash);
      const url = { high: aac.baseUrl, medium: "https://cdn.test/mid", low: "https://cdn.test/low" }[quality];
      const selection = await getDashUrl("BV", 1, quality);
      expect(selection.audioUrl).toBe(url);
      expect(selection.fallbackSources?.length).toBe({ high: 2, medium: 1, low: 0 }[quality]);
    }
  });

  test("没有可播放地址时不返回伪造的候选音轨", async () => {
    support("mp4a.40.2");
    mockDash({ dolby: { audio: [dolby] }, audio: [{ ...aac, baseUrl: "data:text/plain,invalid" }] });
    expect((await getDashUrl("BV", 1)).audioUrl).toBeUndefined();
  });
});

test("SID 音频保留一个备用地址，拒绝文件协议和嵌入凭据", async () => {
  const cdns = ["file:///tmp/a", "https://user@cdn.test/a", aac.baseUrl, aac.baseUrl, "http://backup.test/a"];
  vi.mocked(getAudioWebStreamUrl).mockResolvedValueOnce({
    data: { type: 3, cdns },
  } as Awaited<ReturnType<typeof getAudioWebStreamUrl>>);
  expect(await getAudioUrl(123)).toMatchObject({
    isLossless: true,
    audioUrl: aac.baseUrl,
    fallbackSources: [{ audioUrl: "http://backup.test/a", isLossless: true }],
  });
  expect(isUrlValid("file:///tmp/a?deadline=4102444800")).toBe(false);
  expect(isUrlValid("http://cdn.test/a?deadline=4102444800")).toBe(true);
  expect(isUrlValid("https://cdn.test/a?deadline=10")).toBe(false);
});
