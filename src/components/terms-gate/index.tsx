import { useState } from "react";

import { Button, Checkbox } from "@heroui/react";
import { RiCloseLine, RiFileTextLine } from "@remixicon/react";

import { ReactComponent as LogoIcon } from "@/assets/icons/logo.svg";
import { PRIVACY_POLICY_URL } from "@/common/constants/legal";
import IconButton from "@/components/icon-button";
import ScrollContainer from "@/components/scroll-container";
import { useSettings } from "@/store/settings";
import { TERMS_VERSION } from "@shared/settings/app-settings";

const TERMS_CLAUSES = [
  "本软件是基于哔哩哔哩（B 站）公开接口的跨平台桌面音乐播放器，仅供个人学习、研究与交流使用；与哔哩哔哩及其关联方无任何官方关联、赞助或背书，涉及的名称与商标归其权利人所有。",
  "本软件按 PolyForm Noncommercial License 1.0.0（非商业许可）发布，禁止任何形式的商业用途；源代码公开于项目仓库，可免费获取，如你从第三方渠道付费获取，请向卖家主张权利。",
  "本软件不托管、不分发任何音频、视频、歌词、封面等内容资源，相关内容均来自第三方平台公开接口或你个人账户的授权，版权归原作者及平台所有；歌词、翻译与封面等数据可能存在匹配误差，仅供个人学习参考。",
  "使用本软件应遵守 Bilibili《用户协议》《社区规则》及相关法律法规，尊重内容创作者与平台权益；禁止绕过登录、会员权限、DRM 或加密措施，禁止批量爬取、恶意抓取等违反平台规则的行为。",
  "不得利用本软件从事任何违法违规活动；因你的使用行为产生的任何责任与后果，由你自行承担。",
  "本软件不主动收集、上传你的个人信息，不包含广告或统计追踪服务；设置、播放记录、搜索缓存、登录凭证与 Cookie 等仅保存在你的本机应用数据目录，其中 Cookie 与运行日志以明文形式保存；可在退出登录、清理应用数据或卸载时删除。",
  "登录、外部歌单导入、歌词搜索、机器翻译、一起听等在线功能会向对应第三方平台或你选择的服务器发送必要数据，其处理受相应平台或服务器规则约束；请妥善保管账号与设备，因账号共享、凭证泄露或违反平台规则导致的损失由你自行承担。",
  "本软件按「现状」提供，不作任何明示或暗示的保证，不保证与所有操作系统、设备或第三方服务兼容；第三方接口、服务或政策的变更、限制与中断可能导致部分功能不可用。",
  "在适用法律允许的最大范围内，开发者及贡献者不对因使用或无法使用本软件产生的任何直接、间接、附带或后果性损失承担责任，包括但不限于数据丢失、财产损失或利润损失。",
  "如权利人认为相关内容侵犯其合法权益，请通过项目仓库 Issues 联系处理；开发者可能根据功能与合规需要更新本条款，实质变更后你需要在下次启动时重新阅读并确认；如你不同意本条款任何内容，请选择「不同意并退出」并停止使用本软件。",
];

const TermsGate = () => {
  const updateSettings = useSettings(s => s.update);
  const [accepted, setAccepted] = useState(false);

  const handleAccept = () => {
    updateSettings({ termsAcceptedVersion: TERMS_VERSION });
  };

  const handleQuit = () => {
    if (window.electron?.quitApp) {
      window.electron.quitApp();
      return;
    }
    window.close();
  };

  const openPrivacyPolicy = () => {
    if (window.electron?.openExternal) {
      void window.electron.openExternal(PRIVACY_POLICY_URL);
      return;
    }
    window.open(PRIVACY_POLICY_URL, "_blank", "noopener,noreferrer");
  };

  return (
    <div className="bg-background fixed inset-0 z-[10000] flex overflow-hidden">
      {/* 左侧品牌区：软件图标与名称固定在左上角 */}
      <aside
        data-tauri-drag-region
        className="window-drag flex w-[min(32vw,320px)] shrink-0 flex-col justify-between px-8 pt-8 pb-6"
      >
        <div>
          <div className="flex items-center gap-3">
            <div className="bg-primary/10 text-primary flex size-12 shrink-0 items-center justify-center rounded-2xl">
              <LogoIcon className="size-7" />
            </div>
            <div className="min-w-0">
              <div className="text-xl font-bold tracking-tight">Biu</div>
              <div className="text-default-500 text-xs">音乐播放器</div>
            </div>
          </div>
          <p className="text-default-500 mt-6 max-w-[14rem] text-xs leading-5">
            基于哔哩哔哩公开接口的跨平台桌面音乐播放器，仅供学习与研究使用。
          </p>
        </div>
        <div className="text-default-400 text-xs">条款版本 v{TERMS_VERSION}</div>
      </aside>

      {/* 右侧：条款内容与确认操作 */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div data-tauri-drag-region className="window-drag flex h-11 shrink-0 items-center justify-end px-4">
          <IconButton tooltip="退出应用" className="window-no-drag" onPress={handleQuit}>
            <RiCloseLine size={16} />
          </IconButton>
        </div>

        <main className="flex min-h-0 flex-1 items-center justify-center px-8 pt-2 pb-8">
          <section className="bg-content1 border-default flex h-full max-h-[640px] w-full max-w-2xl flex-col overflow-hidden rounded-xl border shadow-lg">
            <div className="shrink-0 px-6 pt-5 pb-3">
              <div className="flex items-center gap-2">
                <RiFileTextLine className="text-primary" size={18} />
                <h1 className="text-base font-semibold">免责声明与使用条款</h1>
              </div>
              <p className="text-default-500 mt-1.5 text-xs">首次启动前，请仔细阅读以下内容，勾选同意后可继续使用。</p>
            </div>

            <ScrollContainer className="min-h-0 flex-1">
              <ol className="text-default-600 space-y-2 px-6 pb-2 text-xs leading-5">
                {TERMS_CLAUSES.map((clause, index) => (
                  <li key={clause} className="flex gap-2">
                    <span className="text-default-400 w-4 shrink-0 text-right tabular-nums">{index + 1}.</span>
                    <span className="min-w-0">{clause}</span>
                  </li>
                ))}
              </ol>
              <div className="text-default-400 border-default mx-6 mt-3 border-t px-0 pt-3 pb-2 text-xs">
                完整的数据处理说明请阅读
                <button
                  type="button"
                  className="text-primary mx-0.5 underline underline-offset-2"
                  onClick={openPrivacyPolicy}
                >
                  《隐私政策》
                </button>
                。
              </div>
            </ScrollContainer>

            <div className="border-default shrink-0 space-y-2.5 border-t px-6 py-3.5">
              <Checkbox color="primary" size="sm" isSelected={accepted} onValueChange={setAccepted}>
                <span className="text-xs">我已阅读并同意《免责声明与使用条款》</span>
              </Checkbox>
              <div className="flex items-center justify-end gap-2">
                <Button size="sm" variant="light" onPress={handleQuit}>
                  不同意并退出
                </Button>
                <Button size="sm" color="primary" isDisabled={!accepted} onPress={handleAccept}>
                  同意并继续
                </Button>
              </div>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
};

export default TermsGate;
