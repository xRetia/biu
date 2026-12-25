/** Syncplay 服务端单房间名长度上限（握手 features.maxRoomNameLength 通常为 35） */
const MAX_ROOM_NAME_CHARS = 35;
const KEY_HASH_HEX_LENGTH = 12;
const KEY_SUFFIX_LENGTH = KEY_HASH_HEX_LENGTH + 1;
const KEY_SUFFIX_PATTERN = new RegExp(`^(.*)~([0-9a-f]{${KEY_HASH_HEX_LENGTH}})$`);

/** 64 位 FNV-1a 计算房间与密码的派生哈希片段（纯 TS 同步，Tauri/Electron 结果一致） */
function hashRoomKeyPart(baseRoom: string, password: string): string {
  const input = `biu-syncplay-room-key:v1:${baseRoom.trim()}:${password}`;
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (const byte of new TextEncoder().encode(input)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0").slice(0, KEY_HASH_HEX_LENGTH);
}

/**
 * 由基础房间名与可选密码计算服务端真实房间名。
 * - 无密码：原样使用基础房间名，与旧版客户端互通；
 * - 有密码：把密码哈希编进真实房间名后缀，密码不同的人被服务端分到不同房间（协议层隔离）。
 */
export function deriveSyncplayRoomKey(baseRoom: string, password?: string): string {
  const trimmed = baseRoom.trim();
  if (!password) return trimmed;
  const hash = hashRoomKeyPart(trimmed, password);
  const prefix = Array.from(trimmed)
    .slice(0, MAX_ROOM_NAME_CHARS - KEY_SUFFIX_LENGTH)
    .join("");
  return `${prefix}~${hash}`;
}

/** 从服务端真实房间名还原基础房间名用于界面展示与分享链接（分享链接只带基础名与密码，避免二次派生） */
export function stripSyncplayRoomKeySuffix(room: string): string {
  const match = KEY_SUFFIX_PATTERN.exec(room);
  return match ? match[1] : room;
}
