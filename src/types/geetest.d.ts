type GeetestProduct = "float" | "popup" | "custom" | "bind";

type GeetestLanguage = "zh-cn";

interface GeetestInitOptionsBase {
  gt: string;
  challenge: string;
  offline: boolean;
  new_captcha: boolean;
  product?: GeetestProduct;
  width?: string;
  lang?: GeetestLanguage;
  https?: boolean;
  timeout?: number;
  remUnit?: number;
  zoomEle?: string | Element;
  hideSuccess?: boolean;
  hideClose?: boolean;
  hideRefresh?: boolean;
  api_server?: string;
  api_server_v3?: string[];
}

interface GeetestInitOptionsPopupOrBind extends GeetestInitOptionsBase {
  product?: "popup" | "bind";
  area?: string | Element;
  next_width?: string;
  bg_color?: string;
}

interface GeetestInitOptionsFloat extends GeetestInitOptionsBase {
  product?: "float";
  next_width?: string;
}

interface GeetestInitOptionsCustom extends GeetestInitOptionsBase {
  product: "custom";
  area: string | Element;
  next_width?: string;
  bg_color?: string;
}

type GeetestInitOptions =
  | GeetestInitOptionsCustom
  | GeetestInitOptionsPopupOrBind
  | GeetestInitOptionsFloat
  | GeetestInitOptionsBase;

interface GeetestValidate {
  challenge?: string;
  validate?: string;
  seccode?: string;
  geetest_challenge?: string;
  geetest_validate?: string;
  geetest_seccode?: string;
}

interface GeetestValidateError {
  error_code: number;
  msg: string;
}

interface GeetestCaptcha {
  appendTo(target: string | Element): GeetestCaptcha;
  bindForm(target: string | Element): GeetestCaptcha;
  onReady(cb: () => void): GeetestCaptcha;
  onSuccess(cb: () => void): GeetestCaptcha;
  onError(cb: (error?: GeetestValidateError) => void): GeetestCaptcha;
  onClose(cb: () => void): GeetestCaptcha;
  verify(): void;
  getValidate(): GeetestValidate | null | false;
  reset?(): void;
  destroy?(): void;
}

type InitGeetestCallback = (captchaObj: GeetestCaptcha) => void;

declare global {
  interface Geetest4Validate {
    lot_number: string;
    captcha_output: string;
    pass_token: string;
    gen_time: string;
  }

  interface Geetest4InitOptions {
    captchaId: string;
    product?: "float" | "popup" | "bind";
    language?: string;
    protocol?: "http://" | "https://";
    /** 验证窗口创建之前的错误，例如脚本加载失败 */
    onError?: () => void;
  }

  interface Geetest4Captcha {
    onReady(cb: () => void): void;
    onSuccess(cb: () => void): void;
    onError(cb: () => void): void;
    onClose(cb: () => void): void;
    /** 仅 product 为 bind 时可用，onReady 之前调用无效 */
    showCaptcha(): void;
    getValidate(): Geetest4Validate | false;
    destroy(): void;
  }

  interface Window {
    initGeetest(config: GeetestInitOptions, callback: InitGeetestCallback): void;
    initGeetest4(config: Geetest4InitOptions, callback: (captcha: Geetest4Captcha) => void): void;
  }
}

export {};
