import { app, BrowserWindow, type ProcessMetric } from "electron";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { getHeapStatistics } from "node:v8";

const KB = 1024;

// Node 运行时返回 snake_case 字段，@types/node 的声明是 camelCase，这里按运行时实际结构收窄
interface V8HeapStatistics {
  total_heap_size: number;
  used_heap_size: number;
  number_of_native_contexts: number;
  number_of_detached_contexts: number;
}

export interface ProcessSample {
  pid: number;
  type: ProcessMetric["type"];
  label: string;
  workingSetMB: number;
  peakWorkingSetMB: number;
  privateMB: number;
  cpuPercent: number;
}

export interface MemoryDiagnosticsOptions {
  intervalMs?: number;
  outputFile?: string;
  labelRendererWindows?: boolean;
}

function rendererLabel(pid: number): string | null {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (win.webContents.getOSProcessId() === pid) {
        return win.getTitle() || "untitled-window";
      }
    } catch {
      // 窗口已销毁
    }
  }
  return null;
}

export function startMemoryDiagnostics(options: MemoryDiagnosticsOptions = {}) {
  const intervalMs = options.intervalMs ?? 5_000;
  const outputFile = options.outputFile ?? path.join(app.getPath("userData"), "memory-metrics.jsonl");

  const sample = (): ProcessSample[] =>
    app.getAppMetrics().map(metric => {
      const mem = metric.memory;
      const label =
        (options.labelRendererWindows && rendererLabel(metric.pid)) ||
        (metric.type === "Utility" ? `utility:${metric.serviceName ?? metric.name ?? metric.pid}` : null) ||
        (metric.type === "GPU" ? "gpu" : null) ||
        (metric.type === "Browser" ? "browser(main)" : null) ||
        metric.type;

      return {
        pid: metric.pid,
        type: metric.type,
        label,
        workingSetMB: mem.workingSetSize / KB,
        peakWorkingSetMB: mem.peakWorkingSetSize / KB,
        privateMB: mem.privateBytes != null ? mem.privateBytes / KB : 0,
        cpuPercent: metric.cpu.percentCPUUsage,
      };
    });

  const print = (rows: ProcessSample[]) => {
    const totals = rows.reduce(
      (acc, row) => ({ ws: acc.ws + row.workingSetMB, peak: acc.peak + row.peakWorkingSetMB }),
      { ws: 0, peak: 0 },
    );
    console.log(
      `[memory-diag] ${new Date().toISOString()}  总工作集 ${totals.ws.toFixed(1)} MB / 总峰值 ${totals.peak.toFixed(1)} MB`,
    );
    console.table(
      rows.map(row => ({
        type: row.type,
        label: row.label,
        pid: row.pid,
        工作集MB: row.workingSetMB.toFixed(1),
        峰值MB: row.peakWorkingSetMB.toFixed(1),
        私有MB: row.privateMB.toFixed(1),
        CPU百分比: row.cpuPercent.toFixed(1),
      })),
    );
  };

  const timer = setInterval(async () => {
    const rows = sample();
    print(rows);
    try {
      await appendFile(outputFile, `${JSON.stringify({ at: Date.now(), processes: rows })}\n`, "utf8");
    } catch {
      // 落盘失败不影响采样
    }
  }, intervalMs);
  timer.unref();

  void mkdir(path.dirname(outputFile), { recursive: true });

  return () => clearInterval(timer);
}

/** 主进程自身：V8 堆 + 系统级内存 */
export async function sampleMainProcess() {
  const heap = getHeapStatistics() as unknown as V8HeapStatistics;
  const usage = process.memoryUsage();
  const system = await process.getProcessMemoryInfo();
  return {
    at: Date.now(),
    rssMB: usage.rss / KB,
    heapUsedMB: usage.heapUsed / KB,
    externalMB: usage.external / KB,
    arrayBuffersMB: usage.arrayBuffers / KB,
    totalHeapMB: heap.total_heap_size / KB,
    usedHeapMB: heap.used_heap_size / KB,
    nativeContexts: heap.number_of_native_contexts,
    detachedContexts: heap.number_of_detached_contexts,
    systemPrivateMB: system.private / KB,
    systemSharedMB: system.shared / KB,
  };
}

/** 渲染进程：JS 堆 + DOM 计数。注意：DevTools 打开时不能同时 attach debugger */
export async function sampleRendererHeap(win: BrowserWindow) {
  const dbg = win.webContents.debugger;
  if (dbg.isAttached()) {
    return null;
  }
  try {
    dbg.attach("1.3");
    const [heapUsage, domCounters] = await Promise.all([
      dbg.sendCommand("Runtime.getHeapUsage"),
      dbg.sendCommand("Memory.getDOMCounters"),
    ]);
    return {
      at: Date.now(),
      usedJSHeapMB: (heapUsage.usedSize as number) / KB,
      totalJSHeapMB: (heapUsage.totalSize as number) / KB,
      domNodes: domCounters.nodes as number,
      jsEventListeners: domCounters.jsEventListeners as number,
      documents: domCounters.documents as number,
    };
  } finally {
    try {
      await dbg.detach();
    } catch {
      // 已断开
    }
  }
}
