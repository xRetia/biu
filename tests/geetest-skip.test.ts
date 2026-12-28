import { describe, expect, test } from "vitest";

import { geetestInterceptors } from "@/service/request/response-interceptors";

describe("geetestInterceptors", () => {
  test("skipGeetest 请求即使带 v_voucher 也不触发极验验证", async () => {
    const response = {
      data: { code: -352, data: { v_voucher: "voucher" } },
      config: { skipGeetest: true },
    };

    await expect(geetestInterceptors(response as never)).resolves.toBe(response);
  });
});
