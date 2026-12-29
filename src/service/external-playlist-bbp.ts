/**
 * 外部歌单导入 → BBPlayer 共享歌单。
 *
 * 不走 B 站收藏夹写入接口（容易触发 412 限流/风控），改为：
 * 1. 用 BBPlayer 接口创建共享歌单；
 * 2. 逐个读取 B 站稿件详情补齐 BBPlayer 曲目必需的 cid，再按批提交 changes。
 */
import type { BBPTrackInput } from "@/service/bbp-types";
import type { MatchResultItem } from "@/service/external-playlist-match";

import log from "@/common/utils/log";
import { getWebInterfaceView } from "@/service/web-interface-view";
import { useBBPPlaylistStore } from "@/store/bbp-playlist";

/** 每批提交到 BBPlayer 的曲目数 */
const BBP_TRACK_BATCH_SIZE = 25;
/** 批间间隔，避免短时间内集中写入 */
const BBP_BATCH_INTERVAL_MS = 300;
/** 读取 B 站稿件详情的并发数与请求间隔（仅读取详情，不写 B 站收藏） */
const CID_FETCH_CONCURRENCY = 2;
const CID_FETCH_INTERVAL_MS = 300;
/** 详情接口遇到风控/限流信号时的重试等待（仅重试一次） */
const CID_RETRY_DELAY_MS = 3000;
/** 视为限流/风控的 B 站业务码 */
const CID_RATE_LIMIT_CODES = new Set([-352, -412, -799, -1200]);

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface VideoInfo {
  cid: string;
  title?: string;
  author?: string;
  cover?: string;
  duration?: number;
}

const videoInfoCache = new Map<string, VideoInfo>();
const videoInfoPending = new Map<string, Promise<VideoInfo | null>>();
let activeCidRequests = 0;
const cidWaiters: Array<() => void> = [];
let nextCidRequestAt = 0;

async function acquireCidSlot() {
  if (activeCidRequests >= CID_FETCH_CONCURRENCY) {
    await new Promise<void>(resolve => cidWaiters.push(resolve));
  } else {
    activeCidRequests += 1;
  }
  const now = Date.now();
  const scheduled = Math.max(now, nextCidRequestAt);
  nextCidRequestAt = scheduled + CID_FETCH_INTERVAL_MS;
  if (scheduled > now) {
    await sleep(scheduled - now);
  }
}

function releaseCidSlot() {
  const next = cidWaiters.shift();
  if (next) {
    next();
  } else {
    activeCidRequests = Math.max(0, activeCidRequests - 1);
  }
}

function hasRiskVoucher(response: unknown): boolean {
  return Boolean(response && typeof response === "object" && "v_voucher" in (response as Record<string, unknown>));
}

async function fetchVideoInfoUncached(bvid: string): Promise<VideoInfo | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let shouldRetry = false;
    await acquireCidSlot();
    try {
      const res = await getWebInterfaceView({ bvid }, { skipGeetest: true });
      const data = res?.data as unknown as Record<string, unknown> | undefined;
      if (res?.code === 0 && data && data.cid !== undefined && data.cid !== null) {
        const info: VideoInfo = {
          cid: String(data.cid),
          title: typeof data.title === "string" ? data.title : undefined,
          author:
            typeof (data.owner as { name?: unknown } | undefined)?.name === "string"
              ? String((data.owner as { name?: string }).name)
              : undefined,
          cover: typeof data.pic === "string" ? data.pic : undefined,
          duration: typeof data.duration === "number" ? data.duration : undefined,
        };
        videoInfoCache.set(bvid, info);
        return info;
      }

      const rateLimited = CID_RATE_LIMIT_CODES.has(res?.code ?? 0) || hasRiskVoucher(data);
      log.warn(
        `[external-playlist] 读取稿件详情失败（${bvid}，code ${res?.code ?? "?"}${rateLimited ? "，疑似限流" : ""}），第 ${attempt + 1} 次尝试`,
      );
      if (!rateLimited || attempt > 0) return null;
      shouldRetry = true;
    } catch (error) {
      log.warn(`[external-playlist] 读取稿件详情请求异常（${bvid}），第 ${attempt + 1} 次尝试`, error);
      if (attempt > 0) return null;
      shouldRetry = true;
    } finally {
      releaseCidSlot();
    }
    // 等待重试放在释放并发槽之后，避免限流退避期间占着槽位卡住其他稿件详情请求
    if (shouldRetry) await sleep(CID_RETRY_DELAY_MS);
  }
  return null;
}

/** 读取 B 站稿件详情（带缓存、并发限制与失败去重） */
function fetchVideoInfo(bvid: string): Promise<VideoInfo | null> {
  const cached = videoInfoCache.get(bvid);
  if (cached) return Promise.resolve(cached);
  const pending = videoInfoPending.get(bvid);
  if (pending) return pending;
  const promise = fetchVideoInfoUncached(bvid).finally(() => {
    videoInfoPending.delete(bvid);
  });
  videoInfoPending.set(bvid, promise);
  return promise;
}

function toBbpTrack(match: MatchResultItem, info: VideoInfo): BBPTrackInput {
  const bvid = match.bvid;
  const cid = info.cid;
  return {
    unique_key: `bilibili::${bvid}::${cid}`,
    title: info.title?.trim() || match.biliTitle || match.song.title,
    artist_name: info.author?.trim() || match.biliAuthor || match.song.artist || "",
    cover_url: info.cover ?? match.cover ?? "",
    duration: info.duration ?? match.duration ?? match.song.duration ?? 0,
    bilibili_bvid: bvid,
    bilibili_cid: cid,
  };
}

export interface CreateExternalBbpPlaylistParams {
  playlistTitle: string;
  sourceLabel: string;
  matchedCount: number;
  coverUrl?: string;
}

export interface CreateExternalBbpPlaylistResult {
  bbpId: string;
  title: string;
  description: string;
  cover?: string;
}

/** 创建用于承载外部歌单导入曲目的 BBPlayer 共享歌单（初始为空，曲目由后台分批写入） */
export async function createExternalBbpPlaylist(
  params: CreateExternalBbpPlaylistParams,
): Promise<CreateExternalBbpPlaylistResult> {
  const title = params.playlistTitle;
  const description = `由${params.sourceLabel}歌单导入，匹配 ${params.matchedCount} 首`;
  const bbpId = await useBBPPlaylistStore
    .getState()
    .createPlaylist(title, undefined, { description, cover_url: params.coverUrl });
  if (!bbpId) {
    throw new Error("创建 BBPlayer 歌单失败");
  }
  return { bbpId, title, description, cover: params.coverUrl };
}

export interface AddExternalBbpTracksParams {
  onFailed?: (item: MatchResultItem) => void;
  onSuccess?: (item: MatchResultItem) => void;
  /** 用户请求停止：为 true 时立即停止剩余写入，不把未尝试项标记失败 */
  shouldStop?: () => boolean;
}

export interface AddExternalBbpTracksResult {
  /** 本次新写入的曲目数 */
  successCount: number;
  failedCount: number;
  /** 歌单里已存在（按 bvid 判断）而跳过的曲目数 */
  skippedCount: number;
  blocked?: boolean;
  /** 用户主动停止 */
  stopped?: boolean;
}

function isAuthOrPermissionError(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  return status === 401 || status === 403 || status === 404;
}

/**
 * 把匹配到的 B 站视频批量写入 BBPlayer 歌单。
 * 先同步歌单已有曲目并按 bvid 去重，再补齐 cid、转换曲目并按批提交。
 */
export async function addExternalBbpTracks(
  playlistId: string,
  matched: MatchResultItem[],
  onProgress?: (done: number, total: number) => void,
  options?: AddExternalBbpTracksParams,
): Promise<AddExternalBbpTracksResult> {
  const total = matched.length;
  if (!total) return { successCount: 0, failedCount: 0, skippedCount: 0 };

  const store = useBBPPlaylistStore.getState();
  try {
    await store.syncPlaylist(playlistId);
  } catch (error) {
    log.warn(`[external-playlist] 同步 BBPlayer 歌单 ${playlistId} 失败，继续使用本地缓存去重`, error);
  }

  const existingBvids = new Set(
    useBBPPlaylistStore
      .getState()
      .getCachedTracks(playlistId)
      .map(track => track.bilibili_bvid)
      .filter(Boolean),
  );

  let doneCount = 0;
  let successCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let lastProgressAt = 0;
  const report = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressAt < 500) return;
    lastProgressAt = now;
    onProgress(doneCount, total);
  };
  const markFailed = (item: MatchResultItem) => {
    failedCount += 1;
    doneCount += 1;
    options?.onFailed?.(item);
  };

  for (let start = 0; start < matched.length; start += BBP_TRACK_BATCH_SIZE) {
    if (options?.shouldStop?.()) return { successCount, failedCount, skippedCount, stopped: true };
    if (start > 0) await sleep(BBP_BATCH_INTERVAL_MS);
    const batch = matched.slice(start, start + BBP_TRACK_BATCH_SIZE);
    const batchBvids = new Set<string>();
    const pending: Array<{ item: MatchResultItem; info: VideoInfo }> = [];

    // 先过滤已有曲目，再并发读取剩余曲目的 cid
    await Promise.all(
      batch.map(async item => {
        if (options?.shouldStop?.()) return;
        if (!item.bvid) {
          markFailed(item);
          return;
        }
        if (existingBvids.has(item.bvid)) {
          skippedCount += 1;
          doneCount += 1;
          options?.onSuccess?.(item);
          return;
        }
        const info = await fetchVideoInfo(item.bvid);
        if (!info) {
          markFailed(item);
          return;
        }
        if (batchBvids.has(item.bvid)) {
          skippedCount += 1;
          doneCount += 1;
          options?.onSuccess?.(item);
          return;
        }
        batchBvids.add(item.bvid);
        pending.push({ item, info });
      }),
    );

    if (options?.shouldStop?.()) return { successCount, failedCount, skippedCount, stopped: true };

    // 保持批次内的原始顺序提交
    pending.sort((a, b) => matched.indexOf(a.item) - matched.indexOf(b.item));

    if (pending.length) {
      const tracks = pending.map(({ item, info }) => toBbpTrack(item, info));
      try {
        await useBBPPlaylistStore.getState().addTracks(playlistId, tracks);
        for (const { item } of pending) {
          successCount += 1;
          doneCount += 1;
          existingBvids.add(item.bvid);
          options?.onSuccess?.(item);
        }
      } catch (error) {
        const blocked = isAuthOrPermissionError(error);
        log.warn(
          `[external-playlist] 写入 BBPlayer 歌单失败（${playlistId}，本批 ${pending.length} 首）${blocked ? "，停止后续写入" : ""}`,
          error,
        );
        for (const { item } of pending) {
          failedCount += 1;
          doneCount += 1;
          options?.onFailed?.(item);
        }
        if (blocked) {
          // 后面的歌曲无法继续提交：交给补写按钮稍后重试
          for (let index = start + batch.length; index < matched.length; index += 1) {
            const item = matched[index];
            failedCount += 1;
            doneCount += 1;
            options?.onFailed?.(item);
          }
          report(true);
          return { successCount, failedCount, skippedCount, blocked: true };
        }
      }
    }
    report();
  }

  report(true);
  return { successCount, failedCount, skippedCount };
}
