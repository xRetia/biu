import { invoke, isTauri } from "@tauri-apps/api/core";
import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";

interface ProxyResponse {
  status: number;
  headers: Array<[string, string]>;
  body: string;
}

const SKIP_REQUEST_HEADERS = new Set(["host", "content-length", "connection", "accept-encoding"]);

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some(key => key.toLowerCase() === lower);
}

export const tauriAdapter: AxiosAdapter = async config => {
  if (!isTauri()) {
    throw new AxiosError("Tauri 运行环境不可用", "ERR_NETWORK", config);
  }

  const method = (config.method ?? "get").toUpperCase();
  const requestConfig = config as InternalAxiosRequestConfig;
  const url = axios.getUri(requestConfig);

  const headers: Record<string, string> = {};
  const rawHeaders = AxiosHeaders.from(requestConfig.headers as never).toJSON();
  for (const [name, rawValue] of Object.entries(rawHeaders)) {
    if (rawValue === undefined || rawValue === null) continue;
    const lower = name.toLowerCase();
    if (SKIP_REQUEST_HEADERS.has(lower)) continue;
    headers[name] = Array.isArray(rawValue) ? rawValue.join(", ") : String(rawValue);
  }

  let body: string | undefined;
  const data = requestConfig.data;
  if (data !== undefined && data !== null) {
    if (typeof data === "string") {
      body = data;
    } else if (typeof FormData !== "undefined" && data instanceof FormData) {
      const params = new URLSearchParams();
      data.forEach((value, key) => params.append(key, typeof value === "string" ? value : String(value)));
      body = params.toString();
      if (!hasHeader(headers, "content-type")) headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (typeof URLSearchParams !== "undefined" && data instanceof URLSearchParams) {
      body = data.toString();
      if (!hasHeader(headers, "content-type")) headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (typeof data === "object") {
      body = JSON.stringify(data);
      if (!hasHeader(headers, "content-type")) headers["Content-Type"] = "application/json";
    } else {
      body = String(data);
    }
  }

  let response: ProxyResponse;
  try {
    response = await invoke<ProxyResponse>("http_request", {
      request: {
        method,
        url,
        headers: Object.entries(headers),
        body: body ?? null,
        skip_cookies: Boolean(requestConfig.skipCookie),
      },
    });
  } catch (cause) {
    const message = typeof cause === "string" ? cause : cause instanceof Error ? cause.message : "网络请求失败";
    throw new AxiosError(message, "ERR_NETWORK", config);
  }

  const responseHeaders: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    responseHeaders[name.toLowerCase()] = value;
  }

  let parsedData: unknown = response.body;
  const contentType = responseHeaders["content-type"] ?? "";
  const responseType = config.responseType;
  if (responseType !== "text" && responseType !== "arraybuffer" && responseType !== "blob") {
    const trimmed = response.body.trim();
    if (trimmed.length > 0 && (contentType.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("["))) {
      try {
        parsedData = JSON.parse(trimmed);
      } catch {
        parsedData = response.body;
      }
    }
  }

  const axiosResponse: AxiosResponse = {
    data: parsedData,
    status: response.status,
    statusText: "",
    headers: responseHeaders,
    config,
    request: null,
  };

  const validateStatus = config.validateStatus ?? ((status: number) => status >= 200 && status < 300);
  if (!validateStatus(response.status)) {
    throw new AxiosError(
      `Request failed with status code ${response.status}`,
      response.status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
      config,
      null,
      axiosResponse,
    );
  }

  return axiosResponse;
};
