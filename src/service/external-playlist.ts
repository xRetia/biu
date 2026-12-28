/** 拉取外部平台歌单（网易云 / QQ 音乐 / 酷狗），统一映射为 ExternalPlaylist */
import log from "@/common/utils/log";

/** 酷狗曲目文件名格式为「歌手 - 歌名」，与手动输入格式相反，单独解析 */
function parseKugouFilename(filename: string): { title: string; artist: string } {
  const separatorIndex = filename.indexOf(" - ");
  if (separatorIndex <= 0 || separatorIndex >= filename.length - 3) {
    return { title: filename.trim(), artist: "" };
  }
  const artist = filename.slice(0, separatorIndex).trim();
  const title = filename.slice(separatorIndex + 3).trim();
  return title ? { title, artist } : { title: filename.trim(), artist: "" };
}

/** 网易云 api/song/detail 单批最多稳定返回约 200 首（实测传 500 只回约 200 首、传 1000 返回 code 400） */
const NETEASE_DETAIL_BATCH_SIZE = 200;
/** 网易云接口业务成功码 */
const NETEASE_SUCCESS_CODE = 200;
/** 网易云批量歌曲详情批间延迟：连续请求约 30 次会触发 406「操作频繁」，加延迟降低触发概率 */
const NETEASE_BATCH_DELAY_MS = 300;
/** 网易云批量歌曲详情失败（406 等）时的重试等待时间，逐次递增 */
const NETEASE_RETRY_DELAYS_MS = [3000, 10000, 20000];

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 取第一个非空字符串（翻译名/别名数组可能带空项） */
function firstNonEmpty(values?: string[]): string | undefined {
  return values?.map(value => value?.trim()).find(Boolean);
}

function mapNeteaseTrack(track: NeteasePlaylistTrack): ExternalPlaylistItem {
  // 歌单详情 tracks 用 ar/dt，批量歌曲详情 songs 用 artists/duration，两套字段都兼容
  const artists = track.ar ?? track.artists ?? [];
  const durationMs = track.dt ?? track.duration;

  return {
    title: track.name ?? "",
    // playlist/detail 用 tns/alia，批量 song/detail 用 transNames/alias；优先翻译名，其次别名
    translatedTitle:
      firstNonEmpty(track.tns) ??
      firstNonEmpty(track.transNames) ??
      firstNonEmpty(track.alia) ??
      firstNonEmpty(track.alias),
    artist: artists
      .map(artist => artist?.name ?? "")
      .filter(Boolean)
      .join(" / "),
    duration: durationMs ? Math.round(durationMs / 1000) : undefined,
    sourceId: track.id !== undefined ? String(track.id) : undefined,
  };
}

/** 拉取一批网易云歌曲详情；返回 406「操作频繁」等失败时按递增间隔重试，仍失败返回 null */
async function fetchNeteaseSongsDetailWithRetry(batch: number[]): Promise<NeteasePlaylistTrack[] | null> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= NETEASE_RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) {
      await sleep(NETEASE_RETRY_DELAYS_MS[attempt - 1]);
    }
    try {
      const res = await window.electron.fetchNeteaseSongsDetail(batch);
      if (res?.code === NETEASE_SUCCESS_CODE) {
        return res.songs ?? [];
      }
      lastError = new Error(`code ${res?.code} ${res?.message ?? res?.msg ?? ""}`.trim());
      log.warn(
        `[external-playlist] 网易云批量歌曲详情返回异常（code ${res?.code}），第 ${attempt + 1} 次尝试，本批 ${batch.length} 首`,
      );
    } catch (error) {
      lastError = error;
      log.warn(`[external-playlist] 网易云批量歌曲详情请求失败（${batch.length} 首），第 ${attempt + 1} 次尝试`, error);
    }
  }

  log.warn(`[external-playlist] 网易云批量歌曲详情重试后仍失败，跳过本批 ${batch.length} 首`, lastError);
  return null;
}

/**
 * 还原网易云歌单的全部曲目：
 * 超长歌单的 v6/playlist/detail 只返回部分 tracks（实测 1917 首只给 10 条），但 trackIds 是全的。
 * 先把已有 tracks 入 map，缺失的 id 用 api/song/detail 按 200 个一批补齐，最后按 trackIds 顺序重排、去重。
 * 批次间加延迟并在 406 限流时退避重试，避免整批被跳过导致只拿到前面一部分。
 * 接口不返回的下架/无版权曲目自然跳过，调用方用 totalCount 与 itemCount 对比提示。
 */
async function fetchFullNeteaseTracks(
  trackIds: number[],
  existingTracks: NeteasePlaylistTrack[],
): Promise<NeteasePlaylistTrack[]> {
  const uniqueIds = Array.from(new Set(trackIds));
  const songMap = new Map<number, NeteasePlaylistTrack>();
  for (const track of existingTracks) {
    if (track?.id !== undefined) songMap.set(track.id, track);
  }

  const missingIds = uniqueIds.filter(id => !songMap.has(id));
  for (let index = 0; index < missingIds.length; index += NETEASE_DETAIL_BATCH_SIZE) {
    if (index > 0) {
      await sleep(NETEASE_BATCH_DELAY_MS);
    }
    const batch = missingIds.slice(index, index + NETEASE_DETAIL_BATCH_SIZE);
    const songs = await fetchNeteaseSongsDetailWithRetry(batch);
    if (!songs) continue;
    for (const song of songs) {
      if (song?.id !== undefined) songMap.set(song.id, song);
    }
  }

  const ordered = uniqueIds.map(id => songMap.get(id)).filter((track): track is NeteasePlaylistTrack => Boolean(track));
  const missingCount = uniqueIds.length - ordered.length;
  if (missingCount > 0) {
    log.warn(`[external-playlist] 网易云批量详情缺失 ${missingCount} 首（接口未返回，可能下架或无版权）`);
  }
  return ordered;
}

async function fetchNeteaseFullPlaylist(id: string): Promise<ExternalPlaylist | null> {
  const res = await window.electron.fetchNeteasePlaylist(id);
  const playlist = res?.playlist;
  if (!playlist) return null;

  const trackIds = (playlist.trackIds ?? [])
    .map(item => item?.id)
    .filter((itemId): itemId is number => typeof itemId === "number" && Number.isFinite(itemId));
  const existingTracks = (playlist.tracks ?? []).filter(track => Boolean(track?.name));

  const orderedTracks = trackIds.length ? await fetchFullNeteaseTracks(trackIds, existingTracks) : existingTracks;
  const items = orderedTracks.map(mapNeteaseTrack).filter(item => Boolean(item.title));

  log.info(
    `[external-playlist] 网易云歌单 ${id}：trackCount=${playlist.trackCount ?? "-"} trackIds=${trackIds.length} tracks=${existingTracks.length} 实际=${items.length}`,
  );

  if (!playlist.name && !items.length) return null;

  return {
    source: "netease",
    id: playlist.id != null ? String(playlist.id) : id,
    title: playlist.name ?? "未命名歌单",
    intro: playlist.description || undefined,
    coverUrl: playlist.coverImgUrl || undefined,
    itemCount: items.length,
    totalCount: trackIds.length || undefined,
    items,
  };
}

function mapQQMusicPlaylist(res: QQMusicPlaylistResponse): ExternalPlaylist | null {
  const cdlist = res?.cdlist ?? [];
  if (!cdlist.length) return null;

  const first = cdlist[0];
  const items = cdlist
    .flatMap(cd => cd.songlist ?? [])
    .filter(song => song?.songname)
    .map(song => ({
      title: song.songname as string,
      translatedTitle: song.subtitle?.trim() || undefined,
      artist: (song.singer ?? [])
        .map(singer => singer.name ?? "")
        .filter(Boolean)
        .join(" / "),
      duration: song.interval || undefined,
      sourceId: song.songmid ?? song.mid ?? (song.songid ? String(song.songid) : undefined),
    }));

  if (!items.length && !first.dissname) return null;

  return {
    source: "qqmusic",
    id: first.disstid ?? "",
    title: first.dissname ?? "未命名歌单",
    coverUrl: undefined,
    itemCount: items.length,
    totalCount: first.songnum || undefined,
    items,
  };
}

/** QQ 音乐 aiDissInfo 单页条数（实测 1000 首一页，hasmore 表示还有下一页） */
const QQ_DISS_INFO_PAGE_SIZE = 1000;

/**
 * QQ 音乐歌单详情兜底：旧接口 fcg_ucc_getcdinfo_byids_cp 对部分歌单返回 subcode 4000（check privacy error）。
 * musicu 的 music.srfDissInfo.aiDissInfo 可以拿到这类歌单（含标题/简介/封面与分页曲目）。
 */
async function fetchQQMusicDissInfoFull(id: string): Promise<ExternalPlaylist | null> {
  const items: ExternalPlaylistItem[] = [];
  let title = "";
  let intro: string | undefined;
  let coverUrl: string | undefined;
  let total = 0;
  let begin = 0;

  for (let page = 0; page < 20; page += 1) {
    const res = await window.electron.fetchQQMusicDissInfo(id, begin, QQ_DISS_INFO_PAGE_SIZE);
    const data = res?.req_0?.data;
    if (!data) break;

    if (data.dirinfo) {
      title = data.dirinfo.title ?? title;
      intro = data.dirinfo.desc || intro;
      coverUrl = data.dirinfo.picurl || coverUrl;
    }
    total = data.total_song_num ?? total;

    const songs = data.songlist ?? [];
    for (const song of songs) {
      const songTitle = song?.name ?? song?.title ?? "";
      if (!songTitle) continue;
      items.push({
        title: songTitle,
        translatedTitle: song.subtitle?.trim() || undefined,
        artist: (song.singer ?? [])
          .map(singer => singer.name ?? "")
          .filter(Boolean)
          .join(" / "),
        duration: song.interval || undefined,
        sourceId: song.mid ?? song.songmid ?? (song.songid ? String(song.songid) : undefined),
      });
    }

    begin += songs.length;
    if (!songs.length || !data.hasmore || (total && items.length >= total)) break;
  }

  if (!title && !items.length) return null;

  return {
    source: "qqmusic",
    id,
    title: title || "未命名歌单",
    intro,
    coverUrl,
    itemCount: items.length,
    totalCount: total || undefined,
    items,
  };
}

async function mapKugouPlaylist(id: string): Promise<ExternalPlaylist | null> {
  const firstPage = await window.electron.fetchKugouPlaylistPage(id, 1);
  const info = firstPage?.info;
  const firstList = firstPage?.list?.list;
  const total = firstList?.total ?? 0;

  const items: ExternalPlaylistItem[] = (firstList?.info ?? [])
    .map((song): ExternalPlaylistItem | null => {
      if (!song?.filename) return null;
      const parsed = parseKugouFilename(song.filename);
      return {
        title: parsed.title,
        artist: parsed.artist,
        duration: song.duration || undefined,
        sourceId: song.hash || undefined,
      };
    })
    .filter((item): item is ExternalPlaylistItem => item !== null);

  // 接口异常时可能返回 pagesize=0 或非法值，回退到 10；页数同时受总数与实际页大小约束
  const rawPageSize = firstPage?.list?.pagesize;
  const pageSize = rawPageSize && rawPageSize > 0 ? rawPageSize : 10;
  const KUGOU_PLAYLIST_MAX_PAGES = 200;
  const pageCount = total > 0 ? Math.min(KUGOU_PLAYLIST_MAX_PAGES, Math.ceil(total / pageSize)) : 1;

  for (let page = 2; page <= pageCount; page += 1) {
    const res = await window.electron.fetchKugouPlaylistPage(id, page);
    const rawPageItems = res?.list?.list?.info ?? [];
    if (!rawPageItems.length) break;
    const pageItems = rawPageItems
      .map((song): ExternalPlaylistItem | null => {
        if (!song?.filename) return null;
        const parsed = parseKugouFilename(song.filename);
        return {
          title: parsed.title,
          artist: parsed.artist,
          duration: song.duration || undefined,
          sourceId: song.hash || undefined,
        };
      })
      .filter((item): item is ExternalPlaylistItem => item !== null);
    items.push(...pageItems);
  }

  if (!info?.specialname && !items.length) return null;

  return {
    source: "kugou",
    id,
    title: info?.specialname ?? "未命名歌单",
    intro: info?.intro || undefined,
    coverUrl: undefined,
    itemCount: items.length,
    items,
  };
}

interface KugouSongListOutput {
  /** 分享页顶层可能直接给出列表的 global_collection_id */
  global_collection_id?: string;
  src_gid?: string;
  copy_gid?: string;
  info?: {
    listinfo?: {
      name?: string;
      count?: number;
      intro?: string;
      list_create_userid?: number;
      /** 分享页内嵌的列表 global_collection_id（可直接用于全量拉取，无需枚举） */
      global_collection_id?: string;
    };
    songs?: Array<{
      name?: string;
      timelen?: number;
      hash?: string;
    }>;
  };
}

/** 酷狗云歌单接口单页条数：实测 pagesize=200 可一次返回 194 首 */
const KUGOU_COLLECTION_PAGE_SIZE = 200;
/** 枚举用户收藏列表序号的最大次数（global_collection_id 形如 collection_3_{uid}_{n}_0） */
const KUGOU_LIST_SCAN_LIMIT = 80;
/** 连续多少个空序号才停止枚举：酷狗列表序号存在空档（实测用户 n=3~6 连续空，后续还有列表） */
const KUGOU_EMPTY_STREAK_LIMIT = 20;

/** 酷狗歌曲对象（name 为「歌手 - 歌名」，timelen 为毫秒）映射为外部歌单曲目 */
function mapKugouSong(song: { name?: string; timelen?: number; hash?: string }): ExternalPlaylistItem | null {
  if (!song?.name) return null;
  const parsed = parseKugouFilename(song.name);
  return {
    title: parsed.title,
    artist: parsed.artist,
    duration: song.timelen ? Math.round(song.timelen / 1000) : undefined,
    sourceId: song.hash || undefined,
  };
}

/**
 * 拉取酷狗收藏列表的全量歌曲：
 * gcid 不能直接当 global_collection_id 用，但同一用户的收藏列表 global_collection_id
 * 形如 collection_3_{uid}_{n}_0（n 为列表序号）。按分享页的列表名称枚举找到对应列表，再分页拉全。
 */
async function fetchKugouCollectionSongs(
  uid: number,
  listName: string | undefined,
  directCollectionId?: string,
): Promise<{
  items: ExternalPlaylistItem[];
  totalRecords: number;
  noNameCount: number;
  duplicateCount: number;
} | null> {
  let target: { globalCollectionId: string; count: number } | null = null;
  let emptyStreak = 0;

  // 分享页直接给了 global_collection_id 时优先直连，避免枚举
  if (directCollectionId) {
    try {
      const res = await window.electron.fetchKugouCollectionPage(directCollectionId, 0, 2);
      if (res?.data?.list_info) {
        target = { globalCollectionId: directCollectionId, count: res.data.count ?? 0 };
        log.info(`[external-playlist] 酷狗收藏列表直连成功：${directCollectionId}`);
      }
    } catch (error) {
      log.warn(`[external-playlist] 酷狗直连 collection 失败（${directCollectionId}），尝试枚举`, error);
    }
  }

  for (let n = 1; !target && uid > 0 && n <= KUGOU_LIST_SCAN_LIMIT; n += 1) {
    const globalCollectionId = `collection_3_${uid}_${n}_0`;
    try {
      const res = await window.electron.fetchKugouCollectionPage(globalCollectionId, 0, 2);
      const listInfo = res?.data?.list_info;
      if (!listInfo) {
        emptyStreak += 1;
        if (emptyStreak >= KUGOU_EMPTY_STREAK_LIMIT) break;
        continue;
      }
      emptyStreak = 0;
      if (listName && listInfo.name === listName) {
        target = { globalCollectionId, count: res?.data?.count ?? 0 };
        log.info(`[external-playlist] 酷狗收藏列表枚举命中：${globalCollectionId}（${listName}）`);
        break;
      }
    } catch (error) {
      log.warn(`[external-playlist] 酷狗收藏列表探测失败（${globalCollectionId}）`, error);
      break;
    }
  }

  if (!target) return null;

  const items: ExternalPlaylistItem[] = [];
  const seenKeys = new Set<string>();
  let fetchedCount = 0;
  let noNameCount = 0;
  let duplicateCount = 0;

  for (let page = 0; page < 50; page += 1) {
    const res = await window.electron.fetchKugouCollectionPage(
      target.globalCollectionId,
      page * KUGOU_COLLECTION_PAGE_SIZE,
      KUGOU_COLLECTION_PAGE_SIZE,
    );
    const songs = res?.data?.songs ?? [];
    if (!songs.length) break;
    fetchedCount += songs.length;

    for (const song of songs) {
      if (!song?.name) {
        // 酷狗屏蔽（下架）曲目只返回 { fileid, shield: 1 }，没有歌名与 hash，无法导入
        noNameCount += 1;
        continue;
      }
      // 接口返回的列表里同一首歌（同 hash）可能重复出现多次，按 hash 去重；无 hash 时用歌名+时长兜底
      const key = song.hash ? `hash:${song.hash}` : `name:${song.name}:${song.timelen ?? ""}`;
      if (seenKeys.has(key)) {
        duplicateCount += 1;
        continue;
      }
      seenKeys.add(key);
      const item = mapKugouSong(song);
      if (item) items.push(item);
    }

    // 不以「本页不足 pagesize」判断结束（接口偶发短页但后面还有数据），按接口总数与空页判断
    if (target.count && fetchedCount >= target.count) break;
  }

  return items.length ? { items, totalRecords: fetchedCount, noNameCount, duplicateCount } : null;
}

/**
 * 从酷狗收藏列表分享页 HTML 中提取内嵌的 window.$output 数据。
 * 用花括号平衡扫描（处理字符串与转义），避免字符串里的花括号误截断。
 */
function extractKugouSongListOutput(html: string): KugouSongListOutput | null {
  const markerIndex = html.indexOf("window.$output");
  if (markerIndex < 0) return null;

  const start = html.indexOf("{", markerIndex);
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, index + 1)) as KugouSongListOutput;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

/**
 * 酷狗收藏列表分享页（m.kugou.com/songlist/gcid_xxx/）：
 * 分享页只内嵌前 10 首预览；全量通过同用户同名的 collection_3_{uid}_{n}_0 拉取，
 * 枚举或拉取失败时回退到分享页预览（previewOnly 标记）。
 */
async function fetchKugouSongList(gcid: string): Promise<ExternalPlaylist | null> {
  const html = await window.electron.fetchKugouSongListPage(gcid);
  const output = extractKugouSongListOutput(html);
  const listinfo = output?.info?.listinfo;
  const previewSongs = output?.info?.songs ?? [];
  if (!listinfo && !previewSongs.length) return null;

  const title = listinfo?.name ?? "未命名歌单";
  const uid = listinfo?.list_create_userid;
  const directCollectionId =
    listinfo?.global_collection_id || output?.global_collection_id || output?.src_gid || output?.copy_gid || "";

  log.info(
    `[external-playlist] 酷狗收藏页 gcid=${gcid}：name=${listinfo?.name ?? "-"} count=${listinfo?.count ?? "-"} uid=${uid ?? "-"} directCollectionId=${directCollectionId || "-"}`,
  );

  if (uid || directCollectionId) {
    try {
      const full = await fetchKugouCollectionSongs(uid ?? 0, listinfo?.name, directCollectionId || undefined);
      if (full?.items.length) {
        const skippedParts: string[] = [];
        if (full.noNameCount > 0) {
          skippedParts.push(`${full.noNameCount} 首被酷狗屏蔽（接口不返回歌名，无法导入）`);
        }
        if (full.duplicateCount > 0) {
          skippedParts.push(`${full.duplicateCount} 首重复收藏已去重`);
        }
        return {
          source: "kugou",
          id: gcid,
          title,
          intro: listinfo?.intro || undefined,
          coverUrl: undefined,
          itemCount: full.items.length,
          totalCount: full.items.length,
          previewOnly: false,
          notice: skippedParts.length
            ? `歌单共 ${full.totalRecords} 条记录：${skippedParts.join("，")}，实际可导入 ${full.items.length} 首`
            : undefined,
          items: full.items,
        };
      }
    } catch (error) {
      log.warn("[external-playlist] 酷狗收藏列表全量拉取失败，回退到分享页预览", error);
    }
    log.warn("[external-playlist] 酷狗收藏列表未找到全量数据，回退到分享页预览");
  }

  const items = previewSongs
    .map(song => mapKugouSong(song))
    .filter((item): item is ExternalPlaylistItem => item !== null);
  const totalCount = listinfo?.count;

  return {
    source: "kugou",
    id: gcid,
    title,
    intro: listinfo?.intro || undefined,
    coverUrl: undefined,
    itemCount: items.length,
    totalCount,
    previewOnly: Boolean(totalCount && totalCount > items.length),
    items,
  };
}

/**
 * 拉取外部歌单。各平台按自身接口特性拉取：网易云先取 trackIds 再用批量歌曲详情补齐全部曲目，
 * QQ 音乐一次返回歌单元信息与全部曲目，酷狗按页循环直至拿满总数。
 */
export async function fetchExternalPlaylist(params: FetchExternalPlaylistParams): Promise<ExternalPlaylist> {
  switch (params.source) {
    case "netease": {
      const playlist = await fetchNeteaseFullPlaylist(params.id);
      if (!playlist) {
        throw new Error("未能获取网易云歌单内容，请确认链接或稍后重试");
      }
      return playlist;
    }
    case "qqmusic": {
      const res = await window.electron.fetchQQMusicPlaylist(params.id);
      const playlist = mapQQMusicPlaylist(res);
      if (playlist) return playlist;
      // 旧接口对部分歌单返回 subcode 4000（check privacy error），改用 musicu aiDissInfo 兜底
      const fallback = await fetchQQMusicDissInfoFull(params.id);
      if (!fallback) {
        throw new Error("未能获取 QQ 音乐歌单内容，请确认链接或稍后重试");
      }
      return fallback;
    }
    case "kugou": {
      const playlist = params.id.startsWith("gcid_")
        ? await fetchKugouSongList(params.id)
        : await mapKugouPlaylist(params.id);
      if (!playlist) {
        throw new Error("未能获取酷狗歌单内容，请确认链接或稍后重试");
      }
      return playlist;
    }
    default:
      throw new Error("不支持的平台");
  }
}
