import { app, BrowserWindow, type ProcessMetric } from "electron";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

const KB = 1024;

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
