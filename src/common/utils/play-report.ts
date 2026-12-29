import moment from "moment";

import { postClickInterfaceClickWebH5 } from "@/service/click-interface-click-web-h5";
import { postClickInterfaceWebHeartbeat } from "@/service/click-interface-web-heartbeat";
import { useSettings } from "@/store/settings";
import { useUser } from "@/store/user";

import log from "./log";

const HEARTBEAT_INTERVAL_SECONDS = 30;
/** 单次进度增量超过该值视为拖动跳转，不计入真实播放时长 */
const MAX_PROGRESS_STEP_SECONDS = 5;

interface ReportablePlayItem {
  id?: string;
  type?: "mv" | "audio";
  aid?: number | string;
  bvid?: string;
  cid?: number | string;
  duration?: number;
  pageIndex?: number;
}

interface PlayReportSession {
  session: string;
  startTs: number; // seconds
  aid: number;
  bvid?: string;
  cid?: number;
  maxPlayedTime: number; // seconds
  realPlayedTime: number; // seconds
  lastPosition: number; // seconds
  lastReportAt: number; // seconds
  playId?: string;
  paused: boolean;
}

let currentSession: PlayReportSession | null = null;

const normalizeNumber = (value?: number | string): number | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
};

const normalizeDuration = (value?: number): number | undefined => {
  const num = normalizeNumber(value);
  if (num === undefined || num <= 0) return undefined;
  return Math.round(num);
};

const isSameVideo = (item?: ReportablePlayItem) => {
  if (!currentSession || !item) return false;
  const aid = normalizeNumber(item.aid);
  const cid = normalizeNumber(item.cid);
  return (
    item.type === "mv" &&
    aid === currentSession.aid &&
    (cid === undefined || cid === currentSession.cid) &&
    (!item.bvid || item.bvid === currentSession.bvid)
  );
};

const generateSessionId = () => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return "";
};

const checkReportingEnabled = () => {
  const { reportPlayHistory } = useSettings.getState();
  if (!reportPlayHistory) {
    currentSession = null;
    return false;
  }
  return true;
};

/**
 * 开始上报：调用 click/web/h5 接口，建立心跳会话。
 */
export async function beginPlayReport(item?: ReportablePlayItem) {
  if (!checkReportingEnabled()) {
    return;
  }

  const aid = normalizeNumber(item?.aid);
  const cid = normalizeNumber(item?.cid);

  if (!item || item.type !== "mv" || aid === undefined) {
    currentSession = null;
    return;
  }

  const session = generateSessionId();
  const startTs = moment().unix();

  currentSession = {
    session,
    startTs,
    aid,
    bvid: item.bvid,
    cid,
    maxPlayedTime: 0,
    realPlayedTime: 0,
    lastPosition: 0,
    lastReportAt: 0,
    playId: item.id,
    paused: false,
  };

  try {
    await postClickInterfaceClickWebH5(
      {
        mid: useUser.getState().user?.mid,
        lv: useUser.getState().user?.level_info?.current_level,
        aid,
        cid,
        type: 3,
        sub_type: 0,
        part: item.pageIndex,
        ftime: startTs,
        stime: startTs,
        session,
        referer_url: `https://www.bilibili.com/video/${item.bvid}`,
        outer: 0,
        platform: "web",
      },
      {
        w_aid: aid,
        w_part: item.pageIndex,
        w_type: 3,
        w_ftime: startTs,
        w_stime: startTs,
        web_location: 1315873,
      },
    );
  } catch (error) {
    log.warn("[play-report] start report failed", error);
  }
}

/**
 * 周期性心跳上报。
 * playType：0 播放中 / 1 开始播放 / 2 暂停 / 3 继续播放 / 4 结束播放
 */
export async function reportHeartbeat(
  item?: ReportablePlayItem,
  playedTime?: number,
  duration?: number,
  playType: number = 0,
) {
  if (!checkReportingEnabled()) {
    return;
  }

  if (!currentSession && item && item.type === "mv") {
    // beginPlayReport 会在首个 await 之前同步建立会话。
    // 结束上报需要同帧发出、不等待建会话请求，避免调用方随即结束会话时丢失；
    // 其余心跳仍等待建会话请求，保持「先 click/h5 再心跳」的顺序。
    if (playType === 4) void beginPlayReport(item);
    else await beginPlayReport(item);
  }

  const session = currentSession;
  if (!session || !isSameVideo(item)) return;

  const rawPlayed = normalizeNumber(playedTime) ?? 0;
  const played = Math.max(0, rawPlayed);

  // 只累计正常推进的进度，拖动造成的跳变不计入真实播放时长
  const delta = played - session.lastPosition;
  if (delta > 0 && delta <= MAX_PROGRESS_STEP_SECONDS) {
    session.realPlayedTime += delta;
  }
  session.lastPosition = played;
  session.maxPlayedTime = Math.max(session.maxPlayedTime, Math.floor(played));

  // 优先使用视频本身的总时长，音频流时长可能比视频短一两秒，容易把进度算成 99%
  const normalizedDuration = normalizeDuration(item?.duration) ?? normalizeDuration(duration);

  const completed = playType === 4;
  if (completed) {
    // 播放结束：played_time 上报 -1 让 B 站标记为已看完，
    // 否则历史进度会停在接近结尾的 99%，再次打开时会从末尾续播并立刻跳过
    session.maxPlayedTime = Math.max(session.maxPlayedTime, normalizedDuration ?? Math.floor(played));
  }

  let effectivePlayType = playType;
  if (playType === 1) {
    effectivePlayType = session.paused ? 3 : 1;
    session.paused = false;
  } else if (playType === 2) {
    session.paused = true;
  }

  const now = moment().unix();
  const shouldForceSend = effectivePlayType !== 0;
  if (!shouldForceSend && now - session.lastReportAt < HEARTBEAT_INTERVAL_SECONDS) {
    return;
  }

  session.lastReportAt = now;

  const reportedPlayedTime = completed ? -1 : Math.floor(played);
  const realPlayedTime = Math.floor(session.realPlayedTime);

  try {
    await postClickInterfaceWebHeartbeat(
      {
        aid: session.aid,
        bvid: session.bvid,
        cid: session.cid,
        played_time: reportedPlayedTime,
        realtime: realPlayedTime,
        real_played_time: realPlayedTime,
        video_duration: normalizedDuration,
        last_play_progress_time: session.maxPlayedTime,
        max_play_progress_time: session.maxPlayedTime,
        start_ts: session.startTs,
        dt: 2,
        outer: 0,
        play_type: effectivePlayType,
        session: session.session,
      },
      {
        w_start_ts: session.startTs,
        w_mid: useUser.getState().user?.mid,
        w_aid: session.aid,
        w_dt: 2,
        w_realtime: realPlayedTime,
        w_playedtime: reportedPlayedTime,
        w_real_played_time: realPlayedTime,
        w_video_duration: normalizedDuration,
        w_last_play_progress_time: session.maxPlayedTime,
        web_location: 1315873,
      },
    );
  } catch (error) {
    log.warn("[play-report] heartbeat failed", error);
  }
}

export function endPlayReport() {
  currentSession = null;
}
