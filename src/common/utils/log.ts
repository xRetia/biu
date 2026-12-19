import { invoke, isTauri } from "@tauri-apps/api/core";

type LogLevel = "debug" | "info" | "warn" | "error";
type LogArgs = unknown[];

function formatArg(arg: unknown): string {
  if (arg instanceof Error) return arg.stack || `${arg.name}: ${arg.message}`;
  if (typeof arg === "string") return arg;
  if (arg === undefined) return "undefined";
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

function write(level: LogLevel, args: LogArgs): void {
  console[level](...args);
  if (!isTauri()) return;
  const message = args.map(formatArg).join(" ").slice(0, 4000);
  void invoke("write_log", { level, message }).catch(() => {});
}

const log = {
  debug: (...args: LogArgs) => write("debug", args),
  info: (...args: LogArgs) => write("info", args),
  warn: (...args: LogArgs) => write("warn", args),
  error: (...args: LogArgs) => write("error", args),
};

export default log;
