import { Channel, invoke } from "@tauri-apps/api/core";

export const videoLyrics: VideoLyricAPI = {
  model: () => invoke("video_lyrics_model"),
  install: (sourceId, jobId, offline, notify, automatic = false) =>
    invoke("video_lyrics_install", { sourceId, jobId, offline, automatic, updates: new Channel<number>(notify) }),
  match: target => invoke("video_lyrics_match", { target }),
  picture: (bvid, cid, jobId, notify) =>
    invoke("video_lyrics_picture", { bvid, cid, jobId, updates: new Channel<number>(notify) }),
  open: download => invoke("video_lyrics_open", { download: download ?? null }),
  extract: (options, notify) =>
    invoke("video_lyrics_extract", {
      options,
      updates: new Channel<VideoLyricProgress>(notify),
    }),
  cancel: (sourceId, jobId) => invoke("video_lyrics_cancel", { sourceId, jobId }),
  release: sourceId => invoke("video_lyrics_release", { sourceId }),
  api: () => invoke("video_lyrics_api"),
  saveApi: update => invoke("video_lyrics_api_save", { update }),
  forgetApi: provider => invoke("video_lyrics_api_forget", { provider }),
  testApi: update => invoke("video_lyrics_api_test", { update }),
};
