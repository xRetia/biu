import { useEffect, useState } from "react";

import { RiCheckboxBlankLine, RiCheckboxMultipleBlankLine, RiCloseLine, RiSubtractLine } from "@remixicon/react";

import { getElectron } from "@app/lib/electron";

export function Titlebar() {
  const [maximized, setMaximized] = useState(false);
  const platform = getElectron()?.getPlatform() ?? "windows";

  useEffect(() => {
    const electron = getElectron();
    if (!electron) return;

    void electron.isMaximized().then(setMaximized);
    return electron.onWindowMaximizeChange(setMaximized);
  }, []);

  const electron = getElectron();

  return (
    <header
      data-tauri-drag-region
      className="app-drag border-line/70 flex h-10 shrink-0 items-center justify-between border-b px-2"
      onDoubleClick={() => electron?.toggleMaximizeWindow()}
    >
      <div className="text-ink-soft flex items-center gap-2 pl-2 text-xs">
        {platform === "macos" && <div className="w-16 shrink-0" />}
        <span className="text-ink font-semibold tracking-wider">BIU</span>
        <span className="text-ink-soft/80 hidden text-[11px] sm:inline">音乐播放器</span>
      </div>

      {platform !== "macos" && (
        <div className="app-no-drag flex items-center">
          <button
            type="button"
            title="最小化"
            className="text-ink-soft hover:bg-surface-hover hover:text-ink flex h-8 w-11 items-center justify-center rounded-md transition"
            onClick={() => electron?.minimizeWindow()}
          >
            <RiSubtractLine size={16} />
          </button>
          <button
            type="button"
            title={maximized ? "还原" : "最大化"}
            className="text-ink-soft hover:bg-surface-hover hover:text-ink flex h-8 w-11 items-center justify-center rounded-md transition"
            onClick={() => electron?.toggleMaximizeWindow()}
          >
            {maximized ? <RiCheckboxMultipleBlankLine size={14} /> : <RiCheckboxBlankLine size={14} />}
          </button>
          <button
            type="button"
            title="关闭"
            className="text-ink-soft flex h-8 w-11 items-center justify-center rounded-md transition hover:bg-red-500/85 hover:text-white"
            onClick={() => electron?.closeWindow()}
          >
            <RiCloseLine size={17} />
          </button>
        </div>
      )}
    </header>
  );
}
