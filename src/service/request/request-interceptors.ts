import { type InternalAxiosRequestConfig } from "axios";
import moment from "moment";

import { refreshCookie } from "@/common/utils/cookie";
import { useToken } from "@/store/token";

import { encodeParamsWbi } from "./wbi-sign";

let refreshCookiePromise: Promise<unknown> | null = null;

/** 需要刷新时立刻开始刷新流程（不等待），让刷新与启动阶段并行；接口侧再等这个进行中的刷新。 */
export function warmRefreshCookieCheck(): void {
  if (refreshCookiePromise) return;
  if ((useToken.getState().nextCheckRefreshTime || 0) >= moment().unix()) return;
  useToken.setState({ nextCheckRefreshTime: moment().add(30, "seconds").unix() });
  refreshCookiePromise = (async () => {
    try {
      return await refreshCookie();
    } catch (error) {
      // 刷新失败不能留下未处理的 rejection，也不能挡住后续请求
      console.warn("[request] 刷新 Cookie 失败：", error);

      return false;
    }
  })().finally(() => {
    // 无论成功失败都统一推迟到 2 天后；没有请求 await 的启动预热也要在这里收尾
    useToken.setState({ nextCheckRefreshTime: moment().add(2, "days").unix() });
    refreshCookiePromise = null;
  });
}

export const requestInterceptors = async (config: InternalAxiosRequestConfig) => {
  if (!config.skipRefreshCheck) {
    warmRefreshCookieCheck();
    if (refreshCookiePromise) {
      await refreshCookiePromise;
    }
  }

  if (config.useCSRF) {
    const csrfToken = await window.electron.getCookie("bili_jct");
    if (csrfToken) {
      if (config.method === "post") {
        config.data ??= {};
        config.data.csrf = csrfToken;
      } else {
        config.params ??= {};
        config.params.csrf = csrfToken;
      }
    }
  }

  if (config.useWbi) {
    config.params ??= {};
    config.params = await encodeParamsWbi(config.params);
  }

  if (config.useFormData) {
    const formData = new FormData();
    for (const key in config.data) {
      formData.append(key, config.data[key]);
    }
    config.data = formData;
  }

  return config;
};
