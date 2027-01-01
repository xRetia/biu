import { addToast } from "@heroui/react";

export interface GeetestResult {
  validate: string;
  seccode: string;
  challenge: string;
  token: string;
  gt: string;
}

/** 第 4 代极验的结果，字段名与 B 站 validate 接口一致 */
export interface Geetest4Result extends Geetest4Validate {
  token: string;
}

// 内容安全策略（tauri.conf.json 的 script-src）只放行了极验的地址，换地址时要一起改
const loadScript = (src: string) =>
  new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load Geetest script"));
    document.body.appendChild(script);
  });

export const loadGeetestScript = () =>
  typeof window.initGeetest === "function"
    ? Promise.resolve()
    : loadScript("https://static.geetest.com/static/tools/gt.js");

const loadGeetest4Script = () =>
  typeof window.initGeetest4 === "function" ? Promise.resolve() : loadScript("https://static.geetest.com/v4/gt4.js");

interface GetCaptchaParamsResponse {
  code: number;
  message: string;
  data: {
    type: string;
    token: string;
    geetest: {
      gt: string;
      challenge: string;
    };
  };
}

export const verifyGeetest = async (
  getCaptchaParams: () => Promise<GetCaptchaParamsResponse>,
): Promise<GeetestResult | null> => {
  try {
    await loadGeetestScript();

    const res = await getCaptchaParams();
    if (res.code !== 0 || !res.data.geetest) {
      addToast({ title: res.message || "获取验证码失败", color: "danger" });
      return null;
    }

    const { gt, challenge } = res.data.geetest;
    const { token } = res.data;

    return new Promise<GeetestResult | null>(resolve => {
      if (typeof window.initGeetest !== "function") {
        addToast({ title: "极验组件加载失败", color: "danger" });
        resolve(null);
        return;
      }

      window.initGeetest(
        {
          gt,
          challenge,
          offline: false,
          new_captcha: true,
          product: "bind",
          https: true,
        },
        captchaObj => {
          captchaObj.onReady(() => {
            captchaObj.verify();
          });
          captchaObj.onSuccess(() => {
            const result = captchaObj.getValidate();
            if (result && typeof result !== "boolean") {
              resolve({
                validate: result.geetest_validate || "",
                seccode: result.geetest_seccode || "",
                challenge: result.geetest_challenge || challenge,
                token,
                gt,
              });
            } else {
              resolve(null);
            }
          });
          captchaObj.onError(() => {
            addToast({ title: "验证出错", color: "danger" });
            resolve(null);
          });

          if (captchaObj.onClose) {
            captchaObj.onClose(() => {
              resolve(null);
            });
          }
        },
      );
    });
  } catch (err) {
    addToast({ title: err instanceof Error ? err.message : "验证过程异常", color: "danger" });
    return null;
  }
};

const showGeetest4 = ({ token, geetest }: GetCaptchaParamsResponse["data"]) =>
  new Promise<Geetest4Result | null>(resolve => {
    const fail = () => {
      addToast({ title: "验证出错", color: "danger" });
      resolve(null);
    };

    window.initGeetest4(
      { captchaId: geetest.gt, product: "bind", language: "zho", protocol: "https://", onError: fail },
      captcha => {
        captcha.onReady(() => captcha.showCaptcha());
        captcha.onSuccess(() => {
          const result = captcha.getValidate();
          resolve(
            result
              ? {
                  token,
                  lot_number: result.lot_number,
                  captcha_output: result.captcha_output,
                  pass_token: result.pass_token,
                  gen_time: result.gen_time,
                }
              : null,
          );
          captcha.destroy();
        });
        captcha.onError(fail);
        captcha.onClose(() => resolve(null));
      },
    );
  });

/** 风控验证：B 站可能下发第 3 代或第 4 代极验，按返回的类型调起对应的验证 */
export const verifyRiskControl = async (
  getCaptchaParams: () => Promise<GetCaptchaParamsResponse>,
): Promise<Omit<GeetestResult, "gt"> | Geetest4Result | null> => {
  try {
    const res = await getCaptchaParams();
    if (res.code !== 0 || res.data?.type !== "geetest4" || !res.data.geetest) {
      const result = await verifyGeetest(async () => res);
      if (!result) return null;
      const { token, challenge, validate, seccode } = result;
      return { token, challenge, validate, seccode };
    }
    await loadGeetest4Script();
    return await showGeetest4(res.data);
  } catch (err) {
    addToast({ title: err instanceof Error ? err.message : "验证过程异常", color: "danger" });
    return null;
  }
};
