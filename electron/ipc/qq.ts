import { ipcMain } from "electron";

import type { IpcHandlerProps } from "./types";

import { joinQqGroup } from "../qq";
import { channel } from "./channel";

export function registerQqHandlers(props: IpcHandlerProps) {
  ipcMain.handle(channel.qq.joinGroup, async (_event, url: string) => {
    return joinQqGroup(url, props.getMainWindow);
  });
}
