import { type InternalAxiosRequestConfig } from "axios";
import moment from "moment";

import { refreshCookie } from "@/common/utils/cookie";
import { useToken } from "@/store/token";

import { encodeParamsWbi } from "./wbi-sign";

let refreshCookiePromise: Promise<any> | null = null;

/** 需要刷新时立刻开始刷新流程（不等待），让刷新与启动阶段并行；接口侧再等这个进行中的刷新。 */
export function warmRefreshCookieCheck(): void {
  if (refreshCookiePromise) return;
  if ((useToken.getState().nextCheckRefreshTime || 0) >= moment().unix()) return;
  useToken.setState({ nextCheckRefreshTime: moment().add(30, "seconds").unix() });
  refreshCookiePromise = refreshCookie().finally(() => {
    refreshCookiePromise = null;
  });
}

export const requestInterceptors = async (config: InternalAxiosRequestConfig) => {
  if (!config.skipRefreshCheck) {
    warmRefreshCookieCheck();
    if (refreshCookiePromise) {
      try {
        await refreshCookiePromise;
      } finally {
        useToken.setState({ nextCheckRefreshTime: moment().add(2, "days").unix() });
      }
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
