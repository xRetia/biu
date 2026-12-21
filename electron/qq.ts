import { app, shell, type BrowserWindow } from "electron";
import log from "electron-log";
import got from "got";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { pipeline } from "node:stream/promises";

import { channel } from "./ipc/channel";

const QQ_CONFIG_URLS = [
  "https://qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/pcConfig.json",
  "https://im.qq.com/proxy/domain/qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/pcConfig.json",
];
const QQ_PROGRESS_INTERVAL = 400;
const QQ_INSTALL_TIMEOUT = 10 * 60 * 1000;

interface QqClientStatus {
  status: string;
  percent?: number;
  downloaded?: number;
  total?: number;
  message?: string;
}

interface QqOpenResult {
  status: string;
  message?: string;
}

let qqBusy = false;

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function emitStatus(getMainWindow: () => BrowserWindow | null, status: QqClientStatus) {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel.qq.clientStatus, status);
  }
}

function normalizeJson(result: unknown): Record<string, any> | null {
  if (!result || typeof result !== "object") return null;
  return result as Record<string, any>;
}

export function selectDownloadUrl(config: Record<string, any>, platform: string, arch: string): string | null {
  const pick = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  };

  if (platform === "windows") {
    const windows = normalizeJson(config.Windows);
    if (!windows) return null;
    if (arch === "aarch64") {
      return pick(windows.ntDownloadARMUrl) ?? pick(windows.ntDownloadUrl) ?? pick(windows.downloadUrl);
    }
    if (arch === "x86") {
      return pick(windows.ntDownloadUrl) ?? pick(windows.ntDownloadX64Url) ?? pick(windows.downloadUrl);
    }
    return pick(windows.ntDownloadX64Url) ?? pick(windows.ntDownloadUrl) ?? pick(windows.downloadUrl);
  }

  if (platform === "macos") {
    const macos = normalizeJson(config.macOS);
    return pick(macos?.downloadUrl);
  }

  if (platform === "linux") {
    const linux = normalizeJson(config.Linux);
    if (!linux) return null;
    if (arch === "aarch64") {
      return pick(normalizeJson(linux.armDownloadUrl)?.appimage);
    }
    return pick(normalizeJson(linux.x64DownloadUrl)?.appimage);
  }

  return null;
}

function installerDir(): string {
  return `${app.getPath("userData")}/qq-client`;
}

function installerFileName(url: string, platform: string): string {
  const raw = url.split(/[?#]/)[0]?.split("/").pop() ?? "";
  const name = raw.replace(/[^A-Za-z0-9._-]/g, "");
  if (name) return name;
  if (platform === "windows") return "QQ-installer.exe";
  if (platform === "macos") return "QQ-installer.dmg";
  return "QQ-installer.AppImage";
}

function platformName(): "windows" | "macos" | "linux" {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

function archName(): "aarch64" | "x86" | "x64" {
  if (process.arch === "arm64") return "aarch64";
  if (process.arch === "ia32") return "x86";
  return "x64";
}

function decodeRegOutput(buffer: Buffer): string {
  const looksUtf16 = buffer.length > 4 && buffer[1] === 0 && buffer[3] === 0;
  return looksUtf16 ? buffer.toString("utf16le") : buffer.toString("utf8");
}

function queryRegDefault(key: string): string | null {
  try {
    const output = execFileSync("reg", ["query", key, "/ve"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const text = decodeRegOutput(output);
    const line = text.split(/\r?\n/).find(item => item.includes("REG_SZ"));
    if (!line) return null;
    const value = line.split("REG_SZ").slice(1).join("REG_SZ").trim();
    return value || null;
  } catch {
    return null;
  }
}

function protocolRegistered(): boolean {
  if (process.platform !== "win32") return false;
  return ["HKCR\\mqqapi", "HKCU\\Software\\Classes\\mqqapi"].some(key => {
    try {
      execFileSync("reg", ["query", key], {
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore"],
      });
      return true;
    } catch {
      return false;
    }
  });
}

function findQqExecutable(): string | null {
  if (process.platform === "win32") {
    const candidates: string[] = [];
    const pushUnder = (base: string | undefined, parts: string[]) => {
      if (!base) return;
      candidates.push([base, ...parts].join("\\"));
    };

    for (const relative of [
      ["Tencent", "QQNT", "QQ.exe"],
      ["Tencent", "QQ", "Bin", "QQ.exe"],
    ]) {
      pushUnder(process.env.ProgramFiles, relative);
      pushUnder(process.env["ProgramFiles(x86)"], relative);
    }
    pushUnder(process.env.LOCALAPPDATA, ["Programs", "QQNT", "QQ.exe"]);
    pushUnder(process.env.LOCALAPPDATA, ["Tencent", "QQ", "Bin", "QQ.exe"]);

    for (const key of [
      "HKLM\\SOFTWARE\\Tencent\\QQNT",
      "HKCU\\Software\\Tencent\\QQNT",
      "HKLM\\SOFTWARE\\WOW6432Node\\Tencent\\QQ",
      "HKLM\\SOFTWARE\\Tencent\\QQ",
      "HKCU\\Software\\Tencent\\QQ",
    ]) {
      const root = queryRegDefault(key);
      if (root) candidates.push(`${root.replace(/\\+$/, "")}\\QQ.exe`);
    }

    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // 继续检查下一个候选路径
      }
    }
    return null;
  }

  if (process.platform === "darwin") {
    const home = process.env.HOME;
    const candidates = ["/Applications/QQ.app", ...(home ? [`${home}/Applications/QQ.app`] : [])];
    return candidates.find(candidate => fs.existsSync(candidate)) ?? null;
  }

  for (const command of ["qq", "linuxqq"]) {
    try {
      const output = execFileSync("which", [command], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const file = output.toString().trim();
      if (file) return file;
    } catch {
      // 继续检查
    }
  }
  const candidates = ["/opt/QQ/qq", "/usr/bin/linuxqq", "/usr/local/bin/qq"];
  return candidates.find(candidate => fs.existsSync(candidate)) ?? null;
}

function isQqInstalled(): boolean {
  return Boolean(findQqExecutable()) || protocolRegistered();
}

async function openQqUrl(url: string): Promise<void> {
  try {
    await shell.openExternal(url);
    return;
  } catch (error) {
    const exe = findQqExecutable();
    if (!exe) throw error;
    const child = spawn(exe, [url], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  }
}

async function fetchConfig(): Promise<Record<string, any>> {
  let lastError: unknown;
  for (const url of QQ_CONFIG_URLS) {
    try {
      const data = await got(url, {
        headers: { "User-Agent": `Biu/${app.getVersion()}` },
        timeout: { request: 15_000 },
        retry: { limit: 1 },
      }).json<Record<string, any>>();
      if (data && typeof data === "object") return data;
    } catch (error) {
      lastError = error;
    }
  }
  log.error("[qq] fetch config failed:", lastError);
  throw new Error(`获取 QQ 下载配置失败: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function downloadFile(url: string, dest: string, getMainWindow: () => BrowserWindow | null): Promise<void> {
  const part = `${dest}.part`;
  await fs.promises.rm(part, { force: true }).catch(() => {});

  try {
    const stream = got.stream(url, {
      headers: {
        "User-Agent": `Biu/${app.getVersion()}`,
        Accept: "application/octet-stream",
      },
      timeout: { request: 10 * 60 * 1000 },
      retry: { limit: 1 },
    });

    let total = 0;
    let downloaded = 0;
    let lastEmit = 0;

    stream.on("response", response => {
      const length = Number(response.headers["content-length"]);
      if (Number.isFinite(length) && length > 0) total = length;
    });
    stream.on("downloadProgress", progress => {
      downloaded = progress.transferred;
      if (!total && progress.total) total = progress.total;
      const now = Date.now();
      if (now - lastEmit >= QQ_PROGRESS_INTERVAL) {
        lastEmit = now;
        emitStatus(getMainWindow, {
          status: "downloading",
          percent: total > 0 ? Math.min(100, (downloaded / total) * 100) : 0,
          downloaded,
          total,
        });
      }
    });

    emitStatus(getMainWindow, { status: "downloading", percent: 0, downloaded: 0, total });
    await pipeline(stream, fs.createWriteStream(part));
    await fs.promises.rename(part, dest);
    emitStatus(getMainWindow, {
      status: "downloading",
      percent: 100,
      downloaded,
      total,
    });
  } catch (error) {
    await fs.promises.rm(part, { force: true }).catch(() => {});
    throw new Error(`下载 QQ 安装包失败: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function waitForInstallAndOpen(url: string, getMainWindow: () => BrowserWindow | null): Promise<void> {
  const deadline = Date.now() + QQ_INSTALL_TIMEOUT;
  while (Date.now() < deadline) {
    if (isQqInstalled()) {
      try {
        await openQqUrl(url);
        emitStatus(getMainWindow, { status: "opened" });
        return;
      } catch (error) {
        log.warn("[qq] installed but open failed, retrying:", error);
      }
    }
    await delay(2000);
  }
  emitStatus(getMainWindow, {
    status: "installed",
    message: "QQ 安装程序已启动，请完成安装后再次点击加入群聊",
  });
}

async function launchInstaller(
  installer: string,
  url: string,
  getMainWindow: () => BrowserWindow | null,
): Promise<void> {
  if (process.platform === "win32") {
    try {
      const child = spawn(installer, [], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } catch {
      const error = await shell.openPath(installer);
      if (error) throw new Error(`启动 QQ 安装包失败: ${error}`);
    }
    emitStatus(getMainWindow, { status: "installing" });
    await waitForInstallAndOpen(url, getMainWindow);
    return;
  }

  if (process.platform === "darwin") {
    const error = await shell.openPath(installer);
    if (error) throw new Error(`打开 QQ 安装包失败: ${error}`);
    emitStatus(getMainWindow, { status: "installing" });
    await waitForInstallAndOpen(url, getMainWindow);
    return;
  }

  await fs.promises.chmod(installer, 0o755);
  emitStatus(getMainWindow, { status: "installing" });
  const child = spawn(installer, [url], { detached: true, stdio: "ignore" });
  child.unref();
  emitStatus(getMainWindow, { status: "opened" });
}

async function runInstallTask(url: string, getMainWindow: () => BrowserWindow | null): Promise<void> {
  const config = await fetchConfig();
  const platform = platformName();
  const downloadUrl = selectDownloadUrl(config, platform, archName());
  if (!downloadUrl) throw new Error("未找到适用于当前平台的 QQ 安装包");

  const dir = installerDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const dest = `${dir}/${installerFileName(downloadUrl, platform)}`;

  let needDownload = true;
  try {
    const stat = await fs.promises.stat(dest);
    needDownload = stat.size < 1024 * 1024;
  } catch {
    needDownload = true;
  }
  if (needDownload) {
    await downloadFile(downloadUrl, dest, getMainWindow);
  }

  await launchInstaller(dest, url, getMainWindow);
}

/** 打开 QQ 群链接；未安装 QQ 客户端时自动下载官方安装包并启动安装 */
export async function joinQqGroup(url: string, getMainWindow: () => BrowserWindow | null): Promise<QqOpenResult> {
  const target = url?.trim();
  if (!target || !/^(mqqapi:\/\/|https?:\/\/)/i.test(target)) {
    throw new Error("不支持的 QQ 链接");
  }

  if (isQqInstalled()) {
    try {
      await openQqUrl(target);
      return { status: "opened" };
    } catch (error) {
      if (findQqExecutable()) throw error;
    }
  }

  if (qqBusy) {
    return { status: "downloading", message: "正在下载 QQ 客户端安装包，请稍候" };
  }

  qqBusy = true;
  void runInstallTask(target, getMainWindow)
    .catch(error => {
      emitStatus(getMainWindow, {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      qqBusy = false;
    });

  return { status: "downloading" };
}
