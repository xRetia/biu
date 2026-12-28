import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";

import { createKugouMid, createKugouSignature } from "@/common/utils/kugou-sign";

const md5 = (text: string) => createHash("md5").update(text).digest("hex");
const SALT = "OIlwieks28dk2k092lksi2UIkp";

describe("createKugouSignature", () => {
  test("按 key 排序拼接参数并加盐取 MD5", () => {
    const params = { b: "2", a: 1, clienttime: 1700000000 };
    expect(createKugouSignature(params)).toBe(md5(`${SALT}a=1b=2clienttime=1700000000${SALT}`));
  });
});

describe("createKugouMid", () => {
  test("由 GUID 派生十进制设备 mid", () => {
    const guid = "550e8400-e29b-41d4-a716-446655440000";
    const mid = createKugouMid(guid);
    expect(mid).toBe(BigInt(`0x${md5(guid)}`).toString());
    expect(mid).toMatch(/^\d+$/);
  });
});
