/** 绑定的查询身份，不包含仅用于持久化裁剪的更新时间。 */
export function getLyricBindingKey(binding?: ExternalPlaylistLyricBinding) {
  return binding
    ? JSON.stringify([binding.source, binding.sourceId, binding.title, binding.artist, binding.duration])
    : "";
}

/** 手动采用始终优先；自动结果必须属于当前绑定，不能仅按平台名复用。 */
export function canReuseCachedLyrics(cached?: MusicLyrics, bindingKey?: string): cached is MusicLyrics {
  if (!cached) return false;
  if (cached.externalSource === "user") return true;
  return bindingKey ? cached.externalBindingKey === bindingKey : !cached.externalBindingKey;
}
