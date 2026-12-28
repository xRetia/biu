/** 酷狗 Android 接口签名（MD5(盐 + 排序参数串 + 请求体 + 盐)，GET 请求无请求体时 data 为空串） */
import SparkMD5 from "spark-md5";

/** 酷狗标准版 Android 客户端签名盐值 */
const KUGOU_SIGN_SALT = "OIlwieks28dk2k092lksi2UIkp";

export function createKugouSignature(params: Record<string, string | number>, data = ""): string {
  const paramsString = Object.keys(params)
    .sort()
    .map(key => `${key}=${params[key]}`)
    .join("");
  return SparkMD5.hash(`${KUGOU_SIGN_SALT}${paramsString}${data}${KUGOU_SIGN_SALT}`);
}

/** 由随机 GUID 派生酷狗设备 mid：MD5 十六进制转十进制大整数 */
export function createKugouMid(guid: string): string {
  const hex = SparkMD5.hash(guid);
  return BigInt(`0x${hex}`).toString();
}
