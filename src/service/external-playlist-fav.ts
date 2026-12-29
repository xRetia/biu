import type { MatchResultItem } from "@/service/external-playlist-match";

import log from "@/common/utils/log";
import { postFavFolderAdd } from "@/service/fav-folder-add";
import { postFavFolderBatchDeal, postFavFolderDeal } from "@/service/fav-folder-deal";

export interface CreateExternalFavFolderParams {
  playlistTitle: string;
  sourceLabel: string;
  /** 歌单匹配数量，用于收藏夹简介 */
  matchedCount: number;
}

export interface CreateExternalFavFolderResult {
  /** 新建收藏夹完整 id（mlid） */
  mediaId: number;
  title: string;
  cover?: string;
  type?: number;
}

/**
 * 收藏接口节流与风控边界。
 *
 * `/x/v3/fav/resource/deal` 对并发/频率敏感：实测并发 4 收藏 100+ 首时先成功一部分，
 * 之后持续返回 HTTP 412。这里优先走 `batch-deal` 分批写入，统一单并发 + 最小请求间隔。
 *
 * 后台批量写入遵守两条边界：
 * 1. 不弹极验、不尝试绕过验证：遇到 v_voucher / -352 / 412 / 429 / -403 等验证或风控信号立即停止本批写入，
 *    把未完成歌曲如实记为失败（favFailed），交由用户在界面手动补全或前台触发验证。
 * 2. 只有批量接口明确不受支持（HTTP 404/405/501 或业务码 -405）时才回退逐条 deal；
 *    超时、网络抖动、权限拒绝都不触发换接口重试。
 */
const FAV_BATCH_SIZE = 50;
const FAV_BATCH_MIN_INTERVAL_MS = 700;
const FAV_SINGLE_MIN_INTERVAL_MS = 500;

const RATE_LIMIT_STATUS = new Set([412, 429]);
const RATE_LIMIT_CODES = new Set([-352, -412, -799, -1200]);
/** 明确拒绝/权限业务码：后台不应换路径重试 */
const DENIED_CODES = new Set([-403, -101, -102, -111]);
/** 明确表示接口不存在/方法不支持的状态码与业务码 */
const UNSUPPORTED_HTTP_STATUS = new Set([404, 405, 501]);
const UNSUPPORTED_CODES = new Set([-405]);

let nextFavSlotAt = 0;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function getErrorStatus(error: unknown): number | undefined {
  const candidate = error as { response?: { status?: number }; status?: number } | undefined;
  return candidate?.response?.status ?? candidate?.status;
}

function getErrorData(error: unknown): unknown {
  return (error as { response?: { data?: unknown } } | undefined)?.response?.data;
}

/** 服务端要求人机验证、触发限流或明确拒绝访问：必须停止后台写入 */
function isBlockedResponse(code?: number, data?: unknown, status?: number): boolean {
  if (hasRiskVoucher(data)) return true;
  if (typeof status === "number" && (RATE_LIMIT_STATUS.has(status) || status === 403)) return true;
  return typeof code === "number" && (RATE_LIMIT_CODES.has(code) || DENIED_CODES.has(code));
}

function isBlockedError(error: unknown): boolean {
  const status = getErrorStatus(error);
  const body = getErrorData(error) as { code?: number; data?: unknown } | undefined;
  if (isBlockedResponse(body?.code, body && "data" in body ? body.data : body, status)) return true;
  return /status code (412|429)/i.test((error as { message?: string } | undefined)?.message ?? "");
}

/** 批量接口明确不受支持（路由/方法层面）才允许回退逐条写入 */
function isUnsupportedError(error: unknown): boolean {
  const status = getErrorStatus(error);
  const code = (getErrorData(error) as { code?: number } | undefined)?.code;
  return (
    (typeof status === "number" && UNSUPPORTED_HTTP_STATUS.has(status)) ||
    (typeof code === "number" && UNSUPPORTED_CODES.has(code))
  );
}

function isUnsupportedResponse(code?: number): boolean {
  return typeof code === "number" && UNSUPPORTED_CODES.has(code);
}

/** B 站可能返回 code=0 但 data.v_voucher 风控标记，后台请求跳过极验后必须手动识别 */
function hasRiskVoucher(response: unknown): boolean {
  return Boolean(response && typeof response === "object" && "v_voucher" in (response as Record<string, unknown>));
}

async function acquireFavSlot(intervalMs: number) {
  const now = Date.now();
  const scheduled = Math.max(now, nextFavSlotAt);
  nextFavSlotAt = scheduled + intervalMs;
  if (scheduled > now) {
    await sleep(scheduled - now);
  }
}

type BatchOutcome = "success" | "unsupported" | "blocked" | "failed";

/** 收藏一批到指定收藏夹；只有明确不受支持才回退逐条，风控/验证直接停止 */
async function dealFavBatch(mediaId: number, items: MatchResultItem[]): Promise<BatchOutcome> {
  const resources = items.map(item => `${item.aid}:2`).join(",");
  await acquireFavSlot(FAV_BATCH_MIN_INTERVAL_MS);
  try {
    const res = await postFavFolderBatchDeal({
      resources,
      add_media_ids: String(mediaId),
      del_media_ids: "",
    });
    if (isBlockedResponse(res?.code, res?.data)) {
      log.warn(`[external-playlist] 批量收藏遇到服务端验证/风控（code ${res?.code}），停止后台写入`);
      return "blocked";
    }
    if (res?.code === 0) return "success";
    if (isUnsupportedResponse(res?.code)) return "unsupported";
    // 其他业务错误（如参数/收藏夹异常）不换接口重复写入，直接报告失败
    log.warn(`[external-playlist] 收藏夹批量接口返回错误（code ${res?.code} ${res?.message ?? ""}）`);
    return "failed";
  } catch (error) {
    if (isBlockedError(error)) {
      log.warn("[external-playlist] 批量收藏被服务端限流/拒绝，停止后台写入", error);
      return "blocked";
    }
    if (isUnsupportedError(error)) return "unsupported";
    log.warn("[external-playlist] 收藏夹批量接口请求失败，不换接口重试", error);
    return "failed";
  }
}

/** 收藏一条到指定收藏夹：遇到风控/验证返回 blocked，由外层停止剩余写入 */
async function dealFavItem(mediaId: number, item: MatchResultItem): Promise<"success" | "blocked" | "failed"> {
  await acquireFavSlot(FAV_SINGLE_MIN_INTERVAL_MS);
  try {
    const res = await postFavFolderDeal(
      {
        rid: item.aid,
        type: 2,
        platform: "web",
        ga: 1,
        gaia_source: "web_normal",
        add_media_ids: String(mediaId),
      },
      { skipGeetest: true },
    );
    if (isBlockedResponse(res?.code, res?.data)) {
      log.warn(`[external-playlist] 单条收藏遇到服务端验证/风控（code ${res?.code}），停止后台写入`);
      return "blocked";
    }
    if (res?.code === 0) return "success";
    log.warn("[external-playlist] 加入收藏夹失败", { title: item.song.title, code: res.code, message: res.message });
    return "failed";
  } catch (error) {
    if (isBlockedError(error)) {
      log.warn("[external-playlist] 单条收藏被服务端限流/拒绝，停止后台写入", error);
      return "blocked";
    }
    log.warn("[external-playlist] 加入收藏夹失败", { title: item.song.title, error });
    return "failed";
  }
}

export interface AddExternalFavItemsParams {
  /** 单条收藏失败时回调，用于记录哪首需要重试 */
  onFailed?: (item: MatchResultItem) => void;
  /** 单条收藏成功时回调，用于清除待写入标记 */
  onSuccess?: (item: MatchResultItem) => void;
  /** 用户请求停止：为 true 时立即停止剩余写入，不把未尝试项标记失败 */
  shouldStop?: () => boolean;
}

/**
 * 把一组已匹配歌曲批量加入指定 B 站收藏夹。
 * 批量接口明确不受支持时才回退逐条；遇到验证/风控立即停止并把剩余歌曲全部计入失败。
 */
export async function addExternalFavItems(
  mediaId: number,
  matched: MatchResultItem[],
  onProgress?: (done: number, total: number) => void,
  options?: AddExternalFavItemsParams,
): Promise<{ successCount: number; failedCount: number; blocked?: boolean; stopped?: boolean }> {
  const targets = matched.filter(item => item.aid);
  const total = targets.length;
  let successCount = 0;
  let failedCount = 0;
  let doneCount = 0;
  let batchSupported = true;
  const report = () => onProgress?.(doneCount, total);

  const markRemainingFailed = (fromIndex: number) => {
    for (let i = fromIndex; i < targets.length; i += 1) {
      failedCount += 1;
      options?.onFailed?.(targets[i]);
    }
    doneCount = total;
    report();
  };

  for (let start = 0; start < targets.length; start += FAV_BATCH_SIZE) {
    if (options?.shouldStop?.()) return { successCount, failedCount, stopped: true };
    const batch = targets.slice(start, start + FAV_BATCH_SIZE);
    if (batchSupported) {
      const outcome = await dealFavBatch(mediaId, batch);
      if (outcome === "success") {
        for (const item of batch) options?.onSuccess?.(item);
        successCount += batch.length;
        doneCount += batch.length;
        report();
        continue;
      }
      if (outcome === "unsupported") {
        batchSupported = false;
      } else {
        const isBlocked = outcome === "blocked";
        // 批量请求未确认写入结果，整批标记失败，由「补全收藏夹」按实际已有 aid 对账
        for (const item of batch) {
          failedCount += 1;
          options?.onFailed?.(item);
        }
        doneCount += batch.length;
        report();
        if (isBlocked) {
          markRemainingFailed(start + batch.length);
          return { successCount, failedCount, blocked: true };
        }
        continue;
      }
    }

    for (let index = start; index < start + batch.length; index += 1) {
      if (options?.shouldStop?.()) return { successCount, failedCount, stopped: true };
      const item = targets[index];
      const result = await dealFavItem(mediaId, item);
      if (result === "success") {
        successCount += 1;
        options?.onSuccess?.(item);
        doneCount += 1;
        report();
      } else {
        failedCount += 1;
        options?.onFailed?.(item);
        doneCount += 1;
        report();
        if (result === "blocked") {
          markRemainingFailed(index + 1);
          return { successCount, failedCount, blocked: true };
        }
      }
    }
  }

  return { successCount, failedCount };
}

/**
 * 只创建 B 站收藏夹，不等待批量收藏完成。
 * 收藏歌曲由后台任务继续写入，避免弹窗长时间阻塞用户操作。
 */
export async function createExternalFavFolder(
  params: CreateExternalFavFolderParams,
): Promise<CreateExternalFavFolderResult> {
  const res = await postFavFolderAdd({
    title: params.playlistTitle,
    intro: `由${params.sourceLabel}歌单导入，匹配 ${params.matchedCount} 首`,
    privacy: 0,
  });

  if (res?.code !== 0 || !res.data?.id) {
    throw new Error(res?.message || "创建收藏夹失败");
  }

  return {
    mediaId: res.data.id,
    title: res.data.title,
    cover: res.data.cover,
    type: res.data.type,
  };
}
