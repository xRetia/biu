import { useEffect, useState, type ReactNode } from "react";

import { RiRefreshLine } from "@remixicon/react";

import { Button } from "@app/components/ui/button";
import { Spinner } from "@app/components/ui/feedback";
import { getElectron } from "@app/lib/electron";
import { cn } from "@app/lib/utils";
import { useSettings } from "@app/store/settings";
import { toast } from "@app/store/toast";

const THEME_OPTIONS: Array<{ value: AppSettings["themeMode"]; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const QUALITY_OPTIONS: Array<{ value: AudioQuality; label: string }> = [
  { value: "auto", label: "自动（优先无损）" },
  { value: "lossless", label: "无损" },
  { value: "high", label: "高音质" },
  { value: "medium", label: "中音质" },
  { value: "low", label: "低音质" },
];

const COLOR_PRESETS = ["#5a9e7c", "#5b8cff", "#e06c75", "#c678dd", "#e5a84b", "#38b2ac"];
const RADIUS_OPTIONS = [0, 4, 8, 12, 16];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-line bg-surface rounded-2xl border p-5">
      <h2 className="text-ink mb-4 text-sm font-semibold tracking-wide">{title}</h2>
      <div className="flex flex-col gap-4">{children}</div>
    </section>
  );
}

function Row({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6">
      <div className="min-w-0">
        <p className="text-ink text-sm">{label}</p>
        {description && <p className="text-ink-soft mt-0.5 text-xs">{description}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative h-6 w-11 rounded-full border transition",
        checked ? "bg-brand border-transparent" : "border-line bg-surface-hover",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform",
          checked && "translate-x-5",
        )}
      />
    </button>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="border-line bg-surface-hover flex rounded-[var(--radius)] border p-0.5">
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          className={cn(
            "rounded-[calc(var(--radius)-2px)] px-3 py-1.5 text-xs transition",
            value === option.value ? "bg-brand text-brand-ink font-medium" : "text-ink-soft hover:text-ink",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

const selectClass =
  "h-9 min-w-[140px] rounded-[var(--radius)] border border-line bg-surface px-3 text-sm text-ink outline-none transition focus:border-brand/60";

export function SettingsPage() {
  const settings = useSettings(state => state.settings);
  const update = useSettings(state => state.update);
  const reset = useSettings(state => state.reset);

  const [version, setVersion] = useState("");
  const [fonts, setFonts] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const electron = getElectron();
    if (!electron) return;

    void electron
      .getAppVersion()
      .then(setVersion)
      .catch(() => {});

    void electron
      .getFonts()
      .then(list => {
        const families = [...new Set(list.map(font => font.familyName).filter(Boolean))].sort((a, b) =>
          a.localeCompare(b),
        );
        setFonts(families);
      })
      .catch(() => {});
  }, []);

  const handleCheckUpdate = async () => {
    const electron = getElectron();
    if (!electron) return;

    if (!electron.isSupportAutoUpdate()) {
      toast.info("当前运行方式不支持自动更新");
      return;
    }

    setChecking(true);

    try {
      const result = await electron.checkAppUpdate();

      if (result.error) {
        toast.error(result.error);
      } else if (result.isUpdateAvailable) {
        toast.success(`发现新版本 ${result.latestVersion ?? ""}`);
      } else {
        toast.info("当前已是最新版本");
      }
    } catch {
      toast.error("检查更新失败");
    } finally {
      setChecking(false);
    }
  };

  const handleReset = () => {
    reset();
    toast.success("已恢复默认设置");
  };

  const handleBackgroundColor = (value: string) => {
    update({ backgroundColor: value });
  };

  const platform = getElectron()?.getPlatform() ?? "windows";
  const platformLabel = platform === "macos" ? "macOS" : platform === "windows" ? "Windows" : "Linux";

  return (
    <div className="mx-auto max-w-3xl px-7 pt-6 pb-12">
      <h1 className="text-ink text-2xl font-semibold tracking-tight">设置</h1>
      <p className="text-ink-soft mt-1.5 text-sm">外观、播放与应用信息</p>

      <div className="mt-6 flex flex-col gap-5">
        <Section title="外观">
          <Row label="主题模式">
            <Segmented
              value={settings.themeMode}
              options={THEME_OPTIONS}
              onChange={value => update({ themeMode: value })}
            />
          </Row>

          <Row label="主题色" description="按钮与高亮颜色">
            <div className="flex items-center gap-2">
              {COLOR_PRESETS.map(color => (
                <button
                  key={color}
                  type="button"
                  title={color}
                  onClick={() => update({ primaryColor: color })}
                  className={cn(
                    "h-6 w-6 rounded-full border-2 transition",
                    settings.primaryColor === color ? "border-ink scale-110" : "border-transparent",
                  )}
                  style={{ backgroundColor: color }}
                />
              ))}
              <input
                type="color"
                aria-label="自定义主题色"
                value={settings.primaryColor}
                onChange={event => update({ primaryColor: event.target.value })}
                className="h-6 w-6 cursor-pointer rounded-full border-0 bg-transparent p-0"
              />
            </div>
          </Row>

          <Row label="圆角大小">
            <div className="flex items-center gap-1.5">
              {RADIUS_OPTIONS.map(radius => (
                <button
                  key={radius}
                  type="button"
                  onClick={() => update({ borderRadius: radius })}
                  className={cn(
                    "h-8 min-w-9 rounded-[var(--radius)] border px-2 text-xs transition",
                    settings.borderRadius === radius
                      ? "border-brand bg-brand/12 text-brand"
                      : "border-line text-ink-soft hover:bg-surface-hover hover:text-ink",
                  )}
                >
                  {radius}
                </button>
              ))}
            </div>
          </Row>

          <Row label="界面字体">
            <select
              className={selectClass}
              value={settings.fontFamily}
              onChange={event => update({ fontFamily: event.target.value })}
            >
              <option value="system-ui">系统默认</option>
              {!fonts.includes(settings.fontFamily) && settings.fontFamily !== "system-ui" && (
                <option value={settings.fontFamily}>{settings.fontFamily}</option>
              )}
              {fonts.map(font => (
                <option key={font} value={font}>
                  {font}
                </option>
              ))}
            </select>
          </Row>

          <Row label="背景色" description="留空使用主题默认背景">
            <div className="flex items-center gap-2">
              <input
                type="color"
                aria-label="自定义背景色"
                value={settings.backgroundColor || "#0d1117"}
                onChange={event => handleBackgroundColor(event.target.value)}
                className="border-line h-8 w-10 cursor-pointer rounded-[var(--radius)] border bg-transparent p-0.5"
              />
              {settings.backgroundColor && (
                <Button variant="ghost" size="sm" onClick={() => update({ backgroundColor: "" })}>
                  清除
                </Button>
              )}
            </div>
          </Row>
        </Section>

        <Section title="播放">
          <Row label="音质偏好" description="获取音频流时优先选择的档位">
            <select
              className={selectClass}
              value={settings.audioQuality}
              onChange={event => update({ audioQuality: event.target.value as AudioQuality })}
            >
              {QUALITY_OPTIONS.map(option => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </Row>

          <Row label="记录播放历史" description="向 B 站上报播放心跳（后续阶段接入）">
            <Switch
              label="记录播放历史"
              checked={settings.reportPlayHistory}
              onChange={checked => update({ reportPlayHistory: checked })}
            />
          </Row>
        </Section>

        <Section title="关于">
          <Row label="版本" description={version ? `Biu ${version}` : "前端重构版"}>
            <span className="text-ink-soft text-xs">{platformLabel}</span>
          </Row>

          <Row label="应用更新" description="检查是否有新的发布版本">
            <Button variant="outline" size="sm" disabled={checking} onClick={() => void handleCheckUpdate()}>
              {checking ? <Spinner className="h-4 w-4" /> : <RiRefreshLine size={14} />}
              检查更新
            </Button>
          </Row>

          <Row label="恢复默认设置" description="重置所有外观与播放选项">
            <Button variant="outline" size="sm" onClick={handleReset}>
              恢复默认
            </Button>
          </Row>
        </Section>
      </div>
    </div>
  );
}
