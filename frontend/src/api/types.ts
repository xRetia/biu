export interface BiliResponse<T> {
  code: number;
  message: string;
  ttl: number;
  data: T;
}

export interface WbiImg {
  img_url: string;
  sub_url: string;
}

export interface NavData {
  isLogin: boolean;
  mid?: number;
  uname?: string;
  face?: string;
  vipStatus?: number;
  wbi_img?: WbiImg;
}

export interface VideoPage {
  cid: number;
  page: number;
  part: string;
  duration: number;
}

export interface VideoViewData {
  bvid: string;
  aid: number;
  cid: number;
  title: string;
  pic: string;
  duration: number;
  owner?: {
    mid: number;
    name: string;
    face?: string;
  };
  pages?: VideoPage[];
}

export interface DashAudio {
  id: number;
  baseUrl?: string;
  base_url?: string;
  backupUrl?: string[];
  backup_url?: string[];
  bandwidth: number;
  codecs?: string;
  mimeType?: string;
  mime_type?: string;
}

export interface PlayurlData {
  quality?: number;
  dash?: {
    duration?: number;
    audio?: DashAudio[];
    flac?: {
      audio?: DashAudio;
    };
    dolby?: {
      audio?: DashAudio[];
    };
  };
}

export interface RcmdArchive {
  aid: number;
  bvid: string;
  cid?: number;
  title: string;
  cover?: string;
  pic?: string;
  duration?: number;
  pubdate?: number;
  author?:
    | string
    | {
        mid?: number;
        name?: string;
      };
  stat?: {
    view?: number;
    like?: number;
    danmaku?: number;
  };
}

export interface RcmdData {
  archives?: RcmdArchive[];
}

export interface SearchVideoItem {
  aid: number;
  bvid: string;
  title: string;
  author: string;
  pic: string;
  mid: number;
  pubdate?: number;
  play?: number;
  video_review?: number;
  favorites?: number;
  review?: number;
  duration?: string;
  description?: string;
}

export interface SearchData {
  page: number;
  pagesize: number;
  numResults: number;
  numPages: number;
  result: SearchVideoItem[];
}
