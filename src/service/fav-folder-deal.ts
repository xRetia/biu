import { apiRequest } from "./request";

/**
 * 将视频添加到收藏夹 - 请求参数
 * 请求方式：POST（application/x-www-form-urlencoded）
 * 认证方式：Cookie（需要 csrf）或 APP
 */
export interface FavFolderAddRequestParams {
  /** 视频id */
  rid: string | number;
  /** 添加目标收藏夹id，逗号分隔 */
  add_media_ids?: string;
  /** 从目标收藏夹id移除，逗号分隔 */
  del_media_ids?: string;
  /** 视频：2 */
  type: number;
  /** web */
  platform: string;
  /** 1 */
  ga: number;
  /** web_normal */
  gaia_source: string;
}

/**
 * 将视频添加到收藏夹 - 响应类型
 * data 结构与获取收藏夹元数据的 data 一致
 */
export interface FavFolderAddResponse {
  /** 返回值 0：成功 -102：账号被封停 */
  code: number;
  /** 错误信息，默认为 "0" */
  message: string;
  /** 固定为 1 */
  ttl: number;
  /** 响应 data，风控时可能只带 v_voucher */
  data?: unknown;
}

/**
 * 将视频添加到收藏夹，或从收藏夹中移除
 * @param config.skipGeetest 后台批量任务使用，遇到风控时由调用方退避重试而不弹验证码
 */
export function postFavFolderDeal(
  data: FavFolderAddRequestParams,
  config?: { skipGeetest?: boolean },
): Promise<FavFolderAddResponse> {
  return apiRequest.post<FavFolderAddResponse>("/x/v3/fav/resource/deal", data, {
    useCSRF: true,
    useFormData: true,
    ...config,
  });
}

/** B 站 Web 端批量收藏（非官方文档化接口，失败时外部歌单收藏会回退到逐个 deal） */
export interface FavFolderBatchDealRequestParams {
  /** 逗号分隔，格式 `avid:2` */
  resources: string;
  /** 要加入的收藏夹完整 id */
  add_media_ids: string;
  /** 要移出的收藏夹完整 id，未使用时传空串 */
  del_media_ids: string;
}

export interface FavFolderBatchDealResponse {
  code?: number;
  message?: string;
  ttl?: number;
  /** 响应 data，风控时可能只带 v_voucher */
  data?: unknown;
}

export function postFavFolderBatchDeal(data: FavFolderBatchDealRequestParams): Promise<FavFolderBatchDealResponse> {
  return apiRequest.post<FavFolderBatchDealResponse>("/x/v3/fav/resource/batch-deal", data, {
    useCSRF: true,
    useFormData: true,
    skipGeetest: true,
  });
}
