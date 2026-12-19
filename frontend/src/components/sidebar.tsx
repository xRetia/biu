import { useEffect, useState } from "react";
import { NavLink } from "react-router";

import { RiCompassLine, RiMusic2Line, RiSearchLine, RiSettings3Line } from "@remixicon/react";

import { getElectron } from "@app/lib/electron";
import { cn } from "@app/lib/utils";

const groups = [
  {
    title: "浏览",
    items: [
      { to: "/", label: "发现音乐", icon: RiCompassLine, end: true },
      { to: "/search", label: "搜索", icon: RiSearchLine, end: false },
    ],
  },
  {
    title: "应用",
    items: [{ to: "/settings", label: "设置", icon: RiSettings3Line, end: false }],
  },
];

export function Sidebar() {
  const [version, setVersion] = useState("");

  useEffect(() => {
    const electron = getElectron();
    if (!electron) return;

    void electron
      .getAppVersion()
      .then(setVersion)
      .catch(() => {});
  }, []);

  return (
    <aside className="border-line/70 flex w-[216px] shrink-0 flex-col border-r px-3 py-4">
      <div className="mb-6 flex items-center gap-3 px-2">
        <div className="bg-brand text-brand-ink flex h-9 w-9 items-center justify-center rounded-xl shadow-[0_6px_18px_color-mix(in_srgb,var(--brand)_35%,transparent)]">
          <RiMusic2Line size={20} />
        </div>
        <div className="min-w-0">
          <p className="text-ink text-sm font-semibold tracking-wide">Biu</p>
          <p className="text-ink-soft text-[11px]">B 站音乐播放器</p>
        </div>
      </div>

      <nav className="flex flex-1 flex-col gap-5">
        {groups.map(group => (
          <div key={group.title}>
            <p className="text-ink-soft/70 mb-1.5 px-2 text-[11px] font-medium tracking-wider uppercase">
              {group.title}
            </p>
            <div className="flex flex-col gap-0.5">
              {group.items.map(item => {
                const Icon = item.icon;

                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    className={({ isActive }) =>
                      cn(
                        "flex items-center gap-2.5 rounded-[var(--radius)] px-2.5 py-2 text-sm transition",
                        isActive
                          ? "bg-brand/12 text-brand font-medium"
                          : "text-ink-soft hover:bg-surface-hover hover:text-ink",
                      )
                    }
                  >
                    <Icon size={18} />
                    <span>{item.label}</span>
                  </NavLink>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <p className="text-ink-soft/70 px-2 pt-4 text-[11px]">{version ? `版本 ${version}` : "前端重构预览"}</p>
    </aside>
  );
}
