import { useEffect, useState } from "react";

import { Button } from "@heroui/react";
import { RiCloseLine, RiLoginCircleLine, RiMusic2Line } from "@remixicon/react";

import { ReactComponent as LogoIcon } from "@/assets/icons/logo.svg";
import BBPLoginModal from "@/components/bbp-login-modal";
import IconButton from "@/components/icon-button";
import Login from "@/layout/navbar/login";
import { useBBPTokenStore } from "@/store/bbp-token";
import { useSettings } from "@/store/settings";
import { useUser } from "@/store/user";

const LoginGuide = () => {
  const updateSettings = useSettings(s => s.update);
  const biliUser = useUser(s => s.user);
  const bbpToken = useBBPTokenStore(s => s.token);
  const bbpAccount = useBBPTokenStore(s => s.account);
  const [biliLoginOpen, setBiliLoginOpen] = useState(false);
  const [bbpLoginOpen, setBbpLoginOpen] = useState(false);

  // 登录选择页在 Layout 挂载前渲染，需要主动刷新一次用户信息，识别已有 Cookie 的登录态
  useEffect(() => {
    let cancelled = false;

    void useUser
      .getState()
      .updateUser()
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled && useUser.getState().user?.isLogin) {
          useSettings.getState().update({ loginGuideCompleted: true });
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const complete = () => {
    updateSettings({ loginGuideCompleted: true });
  };

  const handleQuit = () => {
    if (window.electron?.quitApp) {
      window.electron.quitApp();
      return;
    }
    window.close();
  };

  const handleBiliLoginOpenChange = (open: boolean) => {
    setBiliLoginOpen(open);
    if (!open && useUser.getState().user?.isLogin) complete();
  };

  const handleBbpLoginOpenChange = (open: boolean) => {
    setBbpLoginOpen(open);
    if (!open && useBBPTokenStore.getState().token) complete();
  };

  return (
    <div className="bg-background fixed inset-0 z-40 flex overflow-hidden">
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
            登录账号后可以同步收藏与歌单，也可以先跳过，稍后在顶部菜单登录。
          </p>
        </div>
        <div className="text-default-400 text-xs">首次设置</div>
      </aside>

      <div className="flex min-h-0 flex-1 flex-col">
        <div data-tauri-drag-region className="window-drag flex h-11 shrink-0 items-center justify-end px-4">
          <IconButton tooltip="退出应用" className="window-no-drag" onPress={handleQuit}>
            <RiCloseLine size={16} />
          </IconButton>
        </div>

        <main className="flex min-h-0 flex-1 items-center justify-center px-8 pt-2 pb-8">
          <section className="bg-content1 border-default flex w-full max-w-2xl flex-col overflow-hidden rounded-xl border shadow-lg">
            <div className="shrink-0 px-6 pt-5 pb-3">
              <h1 className="text-base font-semibold">登录账号</h1>
              <p className="text-default-500 mt-1.5 text-xs">选择一个账号登录，登录成功后自动进入主界面。</p>
            </div>

            <div className="space-y-3 px-6 pb-5">
              <button
                type="button"
                className="border-default hover:border-primary/60 hover:bg-primary/5 flex w-full items-center gap-4 rounded-xl border p-4 text-left transition-colors"
                onClick={() => setBiliLoginOpen(true)}
              >
                <span className="bg-primary/10 text-primary flex size-10 shrink-0 items-center justify-center rounded-xl">
                  <RiLoginCircleLine size={22} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    {biliUser?.isLogin ? "哔哩哔哩已登录" : "登录哔哩哔哩"}
                    {biliUser?.isLogin ? (
                      <span className="bg-success/15 text-success rounded-full px-2 py-0.5 text-[11px]">
                        当前账号{biliUser.uname ? `：${biliUser.uname}` : ""}
                      </span>
                    ) : null}
                  </span>
                  <span className="text-default-500 mt-0.5 block text-xs">
                    {biliUser?.isLogin ? "如需切换账号可重新登录" : "同步收藏夹、历史记录与播放记录，支持高音质播放"}
                  </span>
                </span>
              </button>

              <button
                type="button"
                className="border-default hover:border-secondary/60 hover:bg-secondary/5 flex w-full items-center gap-4 rounded-xl border p-4 text-left transition-colors"
                onClick={() => setBbpLoginOpen(true)}
              >
                <span className="bg-secondary/10 text-secondary flex size-10 shrink-0 items-center justify-center rounded-xl">
                  <RiMusic2Line size={22} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    {bbpToken ? "BBPlayer 已登录" : "登录 BBPlayer"}
                    {bbpToken ? (
                      <span className="bg-success/15 text-success rounded-full px-2 py-0.5 text-[11px]">
                        当前账号{bbpAccount?.name ? `：${bbpAccount.name}` : ""}
                      </span>
                    ) : null}
                  </span>
                  <span className="text-default-500 mt-0.5 block text-xs">
                    {bbpToken ? "如需切换账号可重新登录" : "同步 BBPlayer 的共享歌单与相关数据"}
                  </span>
                </span>
              </button>
            </div>

            <div className="border-default flex shrink-0 items-center justify-between gap-3 border-t px-6 py-3.5">
              <span className="text-default-400 text-xs">可以跳过，随时在顶部菜单登录</span>
              <Button size="sm" variant="light" onPress={complete}>
                {biliUser?.isLogin ? "继续" : "跳过"}
              </Button>
            </div>
          </section>
        </main>
      </div>

      <Login isOpen={biliLoginOpen} onOpenChange={handleBiliLoginOpenChange} />
      <BBPLoginModal isOpen={bbpLoginOpen} onOpenChange={handleBbpLoginOpenChange} />
    </div>
  );
};

export default LoginGuide;
