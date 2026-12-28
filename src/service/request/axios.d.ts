/* eslint-disable */
import axios from 'axios'

declare module 'axios' {
  export interface AxiosInstance {
    request<T = any> (config: AxiosRequestConfig): Promise<T>;
    get<T = any>(url: string, config?: AxiosRequestConfig): Promise<T>;
    delete<T = any>(url: string, config?: AxiosRequestConfig): Promise<T>;
    head<T = any>(url: string, config?: AxiosRequestConfig): Promise<T>;
    post<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T>;
    put<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T>;
    patch<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T>;
  }

  export interface AxiosRequestConfig {
    useFormData?: boolean;
    useWbi?: boolean;
    useCSRF?: boolean;
    skipRefreshCheck?: boolean;
    skipAuth?: boolean;
    /** 跳过全局极验验证拦截（用于批量后台请求，避免反复弹验证码） */
    skipGeetest?: boolean;
    /** 本次请求不携带 B 站登录 Cookie（外部歌单匹配搜索用，避免个性化结果干扰排序） */
    skipCookie?: boolean;
  }
}
