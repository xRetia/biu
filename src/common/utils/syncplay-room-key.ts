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

export function deriveSyncplayRoomKey(baseRoom: string, password?: string): string {
  const trimmed = baseRoom.trim();
  if (!password) return trimmed;
  const hash = hashRoomKeyPart(trimmed, password);
  const prefix = Array.from(trimmed)
    .slice(0, MAX_ROOM_NAME_CHARS - KEY_SUFFIX_LENGTH)
    .join("");
  return `${prefix}~${hash}`;
}

export function stripSyncplayRoomKeySuffix(room: string): string {
  const match = KEY_SUFFIX_PATTERN.exec(room);
  return match ? match[1] : room;
}

export async function hashSyncplayRoomPassword(password: string): Promise<string> {
  // 与服务端 cleanStr(password, 128) 对齐：trim 后按码点截断，避免超长密码两端哈希不一致
  const normalized = Array.from(password.trim()).slice(0, 128).join("");
  const data = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
