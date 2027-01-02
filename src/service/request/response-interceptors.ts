import type { AxiosResponse } from "axios";

import axios from "axios";

export const geetestInterceptors = async (response: AxiosResponse) => {
  // 外部歌单匹配等批量后台请求不弹极验，遇到 -352/412 由调用方按冷却重试处理
  if (response.config.skipGeetest) return response;

  if (response?.data?.data?.v_voucher) {
    const { verifyRiskControl } = await import("@/common/utils/geetest");
    const { postGaiaVGateRegister, postGaiaVGateValidate } = await import("@/service/gaia-vgate");

    // 获取 csrf token (bili_jct)
    const csrf = await window.electron.getCookie("bili_jct");

    const v_voucher = response.data.data.v_voucher;

    // 1. 调用 register 接口获取极验参数
    const getCaptchaParams = () => postGaiaVGateRegister({ v_voucher, csrf });

    // 2. 唤起极验验证
    const result = await verifyRiskControl(getCaptchaParams);

    if (result) {
      // 3. 调用 validate 接口获取 grisk_id (gaia_vtoken)
      const validateRes = await postGaiaVGateValidate({ ...result, csrf });

      if (validateRes.code === 0 && validateRes.data?.grisk_id) {
        const gaia_vtoken = validateRes.data.grisk_id;
        const config = response.config;

        // 4. 原 URL 参数加入 gaia_vtoken
        config.params = { ...config.params, gaia_vtoken };

        // 5. Cookie 加入 x-bili-gaia-vtoken
        await window.electron.setCookie("x-bili-gaia-vtoken", gaia_vtoken);

        return axios(config);
      }
      const { addToast } = await import("@heroui/react");
      addToast({
        title: "验证未通过，未登录状态更易触发 B 站风控，建议登录 B 站账号后重试",
        color: "danger",
      });
      // 保留原始 -352 错误，避免调用方把风控响应当空结果处理
      const error = new Error(response?.data?.message || "请求被 B 站风控拦截") as Error & { code?: number };
      error.code = response?.data?.code;
      throw error;
    }
  }
  return response;
};
