import { vi } from "vitest";

import "@testing-library/jest-dom";

class FakeMediaSession {
  metadata: any;
  playbackState: string = "none";
  setActionHandler() {}
  setPositionState() {}
}

class FakeMediaMetadata {
  constructor(public data: any) {}
}

class FakeAudio {
  preload: string = "none";
  controls: boolean = false;
  crossOrigin: string = "anonymous";
  volume: number = 1;
  muted: boolean = false;
  playbackRate: number = 1;
  loop: boolean = false;
  src: string = "";
  currentTime: number = 0;
  duration: number = 0;
  paused: boolean = true;
  ondurationchange?: () => void;
  ontimeupdate?: () => void;
  onseeked?: () => void;
  onratechange?: () => void;
  onplay?: () => void;
  onpause?: () => void;
  onended?: () => void;
  onerror?: (err: any) => void;
  onplaying?: () => void;
  load() {
    this.duration = 123;
    if (typeof this.ondurationchange === "function") this.ondurationchange();
  }
  async play() {
    this.paused = false;
    if (typeof this.onplay === "function") this.onplay();
    // 与浏览器一致：真正开始出声时会触发 playing
    if (typeof this.onplaying === "function") this.onplaying();
    if (typeof this.ontimeupdate === "function") this.ontimeupdate();
  }
  pause() {
    this.paused = true;
    if (typeof this.onpause === "function") this.onpause();
  }
}

const g: any = globalThis;
const nav: any = g.navigator ?? {};
if (!nav.mediaSession) {
  nav.mediaSession = new FakeMediaSession();
}
if (typeof g.navigator === "undefined") {
  Object.defineProperty(g, "navigator", { value: nav, configurable: true });
}
g.MediaMetadata = FakeMediaMetadata;
g.window = g;
if (typeof g.window.addEventListener !== "function") {
  g.window.addEventListener = () => {};
}
if (typeof g.window.removeEventListener !== "function") {
  g.window.removeEventListener = () => {};
}
g.window.electron = undefined;
g.Audio = FakeAudio as any;

// setup 把 window 换成了 globalThis，jsdom 的 localStorage 随之丢失；
// zustand persist 写入时会直接读 localStorage，这里补一个内存实现。
const localStorageData = new Map<string, string>();
g.localStorage = {
  get length() {
    return localStorageData.size;
  },
  clear: () => localStorageData.clear(),
  getItem: (key: string) => localStorageData.get(key) ?? null,
  key: (index: number) => [...localStorageData.keys()][index] ?? null,
  removeItem: (key: string) => localStorageData.delete(key),
  setItem: (key: string, value: string) => localStorageData.set(key, String(value)),
};

vi.mock("electron-log/renderer", () => {
  const logger = {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
    log: vi.fn(),
  };
  return { default: logger };
});
