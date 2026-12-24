export type SongRequestPolicy = "host" | "admin" | "all";

export interface RoomControlState {
  host?: string;
  admins: string[];
  policy: SongRequestPolicy;
  /** 房间播放模式（PlayMode 枚举值） */
  playMode?: number;
  /** 房间播放倍速 */
  rate?: number;
  /** 房主声明时间戳（毫秒）：多人同时自封时按先声明者优先，避免房主来回打架 */
  claimAt?: number;
}

const PREFIX = "[[BIU]]";

export type RoomControlMessage =
  | {
      type: "state";
      host: string;
      admins: string[];
      policy: SongRequestPolicy;
      playMode?: number;
      rate?: number;
      claimAt?: number;
    }
  | { type: "query" }
  | { type: "transfer"; target: string }
  | { type: "grant"; target: string }
  | { type: "revoke"; target: string }
  | { type: "policy"; policy: SongRequestPolicy };

function encode(value: string) {
  // Chat 限制 150 字符，中文昵称用 encodeURIComponent 会膨胀 9 倍；这里只转义分隔符
  return value
    .replace(/%/g, "%25")
    .replace(/&/g, "%26")
    .replace(/=/g, "%3D")
    .replace(/,/g, "%2C")
    .replace(/\+/g, "%2B")
    .replace(/\?/g, "%3F")
    .replace(/#/g, "%23");
}

function decode(value: string | null) {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

/** 生成走 Syncplay Chat 的紧凑控制消息（服务端聊天上限 150 字符） */
export function encodeRoomControl(message: RoomControlMessage): string {
  switch (message.type) {
    case "state": {
      const admins = message.admins.slice(0, 3).map(encode).join(",");
      let text = `${PREFIX}S?h=${encode(message.host)}&a=${admins}&p=${message.policy}`;
      if (message.playMode) text += `&m=${message.playMode}`;
      if (message.rate) text += `&r=${message.rate}`;
      if (message.claimAt) text += `&c=${Math.round(message.claimAt)}`;
      return text;
    }
    case "query":
      return `${PREFIX}Q`;
    case "transfer":
      return `${PREFIX}T?t=${encode(message.target)}`;
    case "grant":
      return `${PREFIX}G?t=${encode(message.target)}`;
    case "revoke":
      return `${PREFIX}R?t=${encode(message.target)}`;
    case "policy":
      return `${PREFIX}P?p=${message.policy}`;
  }
}

export function decodeRoomControl(text: string | undefined): RoomControlMessage | undefined {
  if (typeof text !== "string" || !text.startsWith(PREFIX)) return undefined;
  const rest = text.slice(PREFIX.length);
  const kind = rest[0];
  const params = new URLSearchParams(rest.slice(1).replace(/^\?/, ""));
  switch (kind) {
    case "S": {
      const host = decode(params.get("h"));
      const policy = params.get("p");
      if (!host || !isSongRequestPolicy(policy)) return undefined;
      const admins = (params.get("a") || "").split(",").map(decode).filter(Boolean);
      const playMode = Number(params.get("m"));
      const rate = Number(params.get("r"));
      const claimAt = Number(params.get("c"));
      return {
        type: "state",
        host,
        admins,
        policy,
        playMode: isPlayMode(playMode) ? playMode : undefined,
        rate: isPlayRate(rate) ? rate : undefined,
        claimAt: Number.isFinite(claimAt) && claimAt > 0 ? claimAt : undefined,
      };
    }
    case "Q":
      return { type: "query" };
    case "T": {
      const target = decode(params.get("t"));
      return target ? { type: "transfer", target } : undefined;
    }
    case "G": {
      const target = decode(params.get("t"));
      return target ? { type: "grant", target } : undefined;
    }
    case "R": {
      const target = decode(params.get("t"));
      return target ? { type: "revoke", target } : undefined;
    }
    case "P": {
      const policy = params.get("p");
      return isSongRequestPolicy(policy) ? { type: "policy", policy } : undefined;
    }
    default:
      return undefined;
  }
}

function isSongRequestPolicy(value: string | null | undefined): value is SongRequestPolicy {
  return value === "host" || value === "admin" || value === "all";
}

/** PlayMode 枚举：1 顺序 / 2 循环 / 3 随机 / 4 单曲 */
function isPlayMode(value: number): boolean {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function isPlayRate(value: number): boolean {
  return Number.isFinite(value) && value >= 0.5 && value <= 2;
}

export function isRoomHost(state: RoomControlState, name: string) {
  return Boolean(state.host) && state.host === name;
}

export function isRoomAdmin(state: RoomControlState, name: string) {
  return state.admins.includes(name);
}

/** 房主/管理员可以控制播放（暂停、模式、倍速） */
export function canControlPlayback(state: RoomControlState, name: string) {
  if (!state.host) return true;
  return isRoomHost(state, name) || isRoomAdmin(state, name);
}

/**
 * 冲突时判断是否采用新的房主主张：
 * - 成员列表已同步且双方都在列表中：最早进入房间的成员优先；
 * - 现房主在列表中而主张者不在：保留现房主；
 * - 列表未同步/无法比较：按昵称字典序取较小者，保证各端计算结果一致。
 */
export function preferHostClaim(claimed: string, existing: string, members: string[], membersSynced: boolean): boolean {
  if (!claimed || !existing || claimed === existing) return false;
  if (!membersSynced || members.length === 0) return claimed < existing;
  const existingIndex = members.indexOf(existing);
  const claimedIndex = members.indexOf(claimed);
  if (existingIndex >= 0 && claimedIndex >= 0) return claimedIndex < existingIndex;
  if (existingIndex >= 0) return false;
  if (claimedIndex >= 0) return true;
  return claimed < existing;
}

/** 切歌、拖动进度只允许房主（管理员也不可）；还没选出房主时放行 */
export function canHostControl(state: RoomControlState, name: string) {
  if (!state.host) return true;
  return isRoomHost(state, name);
}

/** 按房间点歌策略判断能否点歌/改队列 */
export function canRequestSongs(state: RoomControlState, name: string) {
  if (!state.host) return true;
  if (isRoomHost(state, name)) return true;
  if (state.policy === "all") return true;
  if (state.policy === "admin" && isRoomAdmin(state, name)) return true;
  return false;
}

export interface RoomProfileMessage {
  name: string;
  face?: string;
}

/** 成员资料（昵称 + 头像地址），放在共享播放列表的保留条目里随房间同步 */
export function encodeRoomProfile(profile: RoomProfileMessage): string {
  const parts = [`${PREFIX}U?n=${encode(profile.name)}`];
  if (profile.face) parts.push(`f=${encode(profile.face)}`);
  return parts.join("&");
}

export function decodeRoomProfile(text: string | undefined): RoomProfileMessage | undefined {
  if (typeof text !== "string" || !text.startsWith(`${PREFIX}U?`)) return undefined;
  const params = new URLSearchParams(text.slice(PREFIX.length + 1).replace(/^\?/, ""));
  const name = decode(params.get("n"));
  if (!name) return undefined;
  const face = decode(params.get("f"));
  const safeFace = /^https?:\/\/\S+$/i.test(face) ? face : undefined;
  return { name, face: safeFace };
}

/** 是否为房间控制保留条目（不是真实曲目） */
export function isRoomControlEntry(text: string | undefined) {
  return typeof text === "string" && text.startsWith(PREFIX);
}
