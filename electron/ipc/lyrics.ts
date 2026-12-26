import { ipcMain } from "electron";

import { translateTextsToZh } from "./api/bing-translate";
import { getLyricsByLrclib } from "./api/lrclib-lyric";
import { getLyricsByNetease, getSongByNetease, getSongDetailByNetease } from "./api/netease-lyric";
import { channel } from "./channel";
import { addFurigana, destroyFuriganaWorker } from "./furigana";

export function registerLyricsHandlers() {
  ipcMain.handle(channel.lyrics.searchNeteaseSongs, async (_, params: SearchSongByNeteaseParams) => {
    return getSongByNetease(params);
  });

  ipcMain.handle(channel.lyrics.getNeteaseLyrics, async (_, params: GetLyricsByNeteaseParams) => {
    return getLyricsByNetease(params);
  });

  ipcMain.handle(channel.lyrics.getNeteaseSongDetail, async (_, params: GetSongDetailByNeteaseParams) => {
    return getSongDetailByNetease(params);
  });

  ipcMain.handle(channel.lyrics.searchLrclib, async (_, params: SearchSongByLrclibParams) => {
    return getLyricsByLrclib(params);
  });

  ipcMain.handle(channel.lyrics.translate, async (_, texts: string[]) => {
    if (!Array.isArray(texts) || !texts.length) return [];
    return translateTextsToZh(texts);
  });

  ipcMain.handle(channel.lyrics.addFurigana, async (_, text: string) => {
    return addFurigana(text);
  });

  ipcMain.handle(channel.lyrics.releaseFurigana, async () => {
    destroyFuriganaWorker();
  });
}
