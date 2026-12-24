import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeWorker extends EventEmitter {
  pid: number;
  killed: boolean;
  sent: Array<{ type: string; id: number; text: string }>;
  postMessage: (msg: { type: string; id: number; text: string }) => void;
  kill: () => void;
}

const forked: FakeWorker[] = [];

vi.mock("electron", () => ({
  utilityProcess: {
    fork: vi.fn(() => {
      const proc: FakeWorker = Object.assign(new EventEmitter(), {
        pid: 1000 + forked.length,
        killed: false,
        sent: [] as FakeWorker["sent"],
        postMessage(msg: { type: string; id: number; text: string }) {
          proc.sent.push(msg);
        },
        kill() {
          proc.killed = true;
        },
      });
      forked.push(proc);
      return proc;
    }),
  },
}));
vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { addFurigana, destroyFuriganaWorker } from "../electron/ipc/furigana";

async function flushAsync() {
  await new Promise(resolve => setTimeout(resolve, 10));
}

describe("假名注音子进程生命周期竞态", () => {
  beforeEach(() => {
    destroyFuriganaWorker();
    forked.length = 0;
  });

  it("旧子进程迟到的 exit 不清空新子进程引用，也不结清新子进程的挂起请求", async () => {
    const p1 = addFurigana("漢字");
    expect(forked).toHaveLength(1);
    const proc1 = forked[0];
    proc1.emit("message", { type: "ready" });
    await vi.waitFor(() => expect(proc1.sent).toHaveLength(1));
    const req1Id = proc1.sent[0].id;

    // 关闭假名：销毁旧进程，但 kill 的 exit 事件尚未回调（模拟异步退出延迟）
    destroyFuriganaWorker();
    expect(proc1.killed).toBe(true);
    await expect(p1).resolves.toBe("漢字");
    expect(proc1.sent[0].id).toBe(req1Id);

    // 立刻重新开启假名：fork 新进程并发出转换请求
    let p2Settled = false;
    const p2 = addFurigana("漢字").then(result => {
      p2Settled = true;
      return result;
    });
    expect(forked).toHaveLength(2);
    const proc2 = forked[1];
    proc2.emit("message", { type: "ready" });
    await vi.waitFor(() => expect(proc2.sent).toHaveLength(1));

    // 旧进程此刻才触发 exit：不能干扰新进程
    proc1.emit("exit", 0);
    await flushAsync();

    expect(p2Settled).toBe(false);
    proc2.emit("message", {
      type: "converted",
      id: proc2.sent[0].id,
      ok: true,
      text: "<ruby>漢<rt>かん</rt></ruby>",
    });
    await expect(p2).resolves.toBe("<ruby>漢<rt>かん</rt></ruby>");

    // 后续请求继续复用新进程，不会把新进程当孤儿丢弃而再 fork 一个
    const p3 = addFurigana("字");
    await flushAsync();
    expect(forked).toHaveLength(2);
    expect(proc2.sent).toHaveLength(2);
    proc2.emit("message", {
      type: "converted",
      id: proc2.sent[1].id,
      ok: true,
      text: "<ruby>字<rt>じ</rt></ruby>",
    });
    await expect(p3).resolves.toBe("<ruby>字<rt>じ</rt></ruby>");

    destroyFuriganaWorker();
    proc2.emit("exit", 0);
  });

  it("当前子进程异常退出时结清挂起请求并回退原文，后续请求可重启子进程", async () => {
    const p1 = addFurigana("漢");
    const proc1 = forked[0];
    proc1.emit("message", { type: "ready" });
    await vi.waitFor(() => expect(proc1.sent).toHaveLength(1));

    proc1.emit("exit", 1);
    await expect(p1).resolves.toBe("漢");

    const p2 = addFurigana("漢");
    expect(forked).toHaveLength(2);
    forked[1].emit("message", { type: "ready" });
    await vi.waitFor(() => expect(forked[1].sent).toHaveLength(1));
    forked[1].emit("message", {
      type: "converted",
      id: forked[1].sent[0].id,
      ok: true,
      text: "<ruby>漢<rt>かん</rt></ruby>",
    });
    await expect(p2).resolves.toBe("<ruby>漢<rt>かん</rt></ruby>");

    destroyFuriganaWorker();
    forked[1].emit("exit", 0);
  });

  it("非字符串入参安全返回空串且不启动子进程", async () => {
    await expect(addFurigana(undefined as never)).resolves.toBe("");
    await expect(addFurigana(123 as never)).resolves.toBe("");
    expect(forked).toHaveLength(0);
  });
});
