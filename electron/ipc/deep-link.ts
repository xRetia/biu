import { ipcMain } from "electron";

import { takePendingDeepLinks } from "../deep-link";
import { channel } from "./channel";

export function registerDeepLinkHandlers() {
  ipcMain.handle(channel.deepLink.takePending, () => takePendingDeepLinks());
}
