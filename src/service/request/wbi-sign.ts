import { isNil } from "es-toolkit/predicate";
import SparkMD5 from "spark-md5";

import { getUserInfo } from "@/service/user-info";
import { useUser } from "@/store/user";

const mixinKeyEncTab = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41,
  13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34,
  44, 52,
];

// 对 imgKey 和 subKey 进行字符顺序打乱编码
const getMixinKey = (orig: string) =>
  mixinKeyEncTab
    .map(n => orig[n])
    .join("")
    .slice(0, 32);

function keysFromUrls(img_url?: string, sub_url?: string) {
  return {
    img_key: img_url?.slice(img_url.lastIndexOf("/") + 1, img_url.lastIndexOf(".")) ?? "",
    sub_key: sub_url?.slice(sub_url.lastIndexOf("/") + 1, sub_url.lastIndexOf(".")) ?? "",
  };
}

interface WbiKeys {
  img_key: string;
  sub_key: string;
}

/** wbi 键每日轮换，进程内缓存 12 小时覆盖一个轮换周期，避免每个签名请求都重打 nav。 */
const WBI_KEYS_TTL_MS = 12 * 60 * 60 * 1000;

let wbiKeysCache: { keys: WbiKeys; fetchedAt: number } | null = null;
let wbiKeysPromise: Promise<WbiKeys> | null = null;

function isWbiKeysCacheFresh(): boolean {
  return wbiKeysCache !== null && Date.now() - wbiKeysCache.fetchedAt < WBI_KEYS_TTL_MS;
}

// 获取最新的 img_key 和 sub_key。登录态直接用用户信息里的 wbi_img；
// 未登录时导航接口返回的签名键持久缓存一个轮换周期（并发请求共享进行中的那次拉取）。
async function getWbiKeys(): Promise<WbiKeys> {
  const user = useUser.getState().user;
  const userKeys =
    user?.wbi_img?.img_url && user?.wbi_img?.sub_url ? keysFromUrls(user.wbi_img.img_url, user.wbi_img.sub_url) : null;
  if (userKeys) return userKeys;
  // 登录态但没有 wbi_img：不用未登录时缓存的匿名键
  if (user) wbiKeysCache = null;
  if (isWbiKeysCacheFresh()) return wbiKeysCache!.keys;
  if (wbiKeysPromise) return wbiKeysPromise;

  wbiKeysPromise = getUserInfo()
    .then(getUserSignRes => {
      const keys = keysFromUrls(getUserSignRes?.data?.wbi_img?.img_url, getUserSignRes?.data?.wbi_img?.sub_url);
      // 拉取失败回退的空键不进缓存，保证下一次请求仍会重试
      if (keys.img_key && keys.sub_key) {
        wbiKeysCache = { keys, fetchedAt: Date.now() };
      }
      return keys;
    })
    .catch(() => ({ img_key: "", sub_key: "" }))
    .finally(() => {
      wbiKeysPromise = null;
    });
  return wbiKeysPromise;
}

// 为请求参数进行 wbi 签名
export async function encodeParamsWbi(params: { [key: string]: string | number | object }) {
  const { img_key, sub_key } = await getWbiKeys();

  if (!img_key || !sub_key) {
    return params;
  }

  const mixin_key = getMixinKey(img_key + sub_key),
    curr_time = Math.round(Date.now() / 1000),
    chr_filter = /[!'()*]/g;

  Object.assign(params, { wts: curr_time }); // 添加 wts 字段
  // 按照 key 重排参数
  const query = Object.keys(params)
    .filter(key => !isNil(params[key]))
    .sort()
    .map(key => {
      // 过滤 value 中的 "!'()*" 字符
      const value = params[key].toString().replace(chr_filter, "");
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join("&");

  const wbiSign = SparkMD5.hash(query + mixin_key);

  return {
    ...params,
    w_rid: wbiSign,
  };
}
