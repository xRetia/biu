/**
 * 从 Content-Range 响应头中解析资源总大小
 * @example parseContentRangeTotal("bytes 0-0/24255359") // 24255359
 * @returns 总字节数；头缺失、格式不对或总大小未知（`*`）时返回 0
 */
export const parseContentRangeTotal = (contentRange?: string | string[]) => {
  const value = Array.isArray(contentRange) ? contentRange[0] : contentRange;
  const match = value?.trim().match(/^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i);
  if (!match) return 0;

  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : 0;
};
