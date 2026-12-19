import { RiCheckLine, RiErrorWarningLine, RiInformationLine } from "@remixicon/react";

import { cn } from "@app/lib/utils";
import { useToast } from "@app/store/toast";

const iconMap = {
  info: RiInformationLine,
  success: RiCheckLine,
  error: RiErrorWarningLine,
};

const iconColorMap = {
  info: "text-ink-soft",
  success: "text-brand",
  error: "text-red-400",
};

export function Toaster() {
  const items = useToast(state => state.items);
  const dismiss = useToast(state => state.dismiss);

  if (items.length === 0) return null;

  return (
    <div className="pointer-events-none fixed right-5 bottom-28 z-[100] flex w-80 flex-col gap-2">
      {items.map(item => {
        const Icon = iconMap[item.type];

        return (
          <button
            key={item.id}
            type="button"
            onClick={() => dismiss(item.id)}
            className="animate-slide-up border-line bg-canvas/95 text-ink pointer-events-auto flex items-start gap-2.5 rounded-[var(--radius)] border px-3.5 py-2.5 text-left text-sm shadow-[var(--shadow)] backdrop-blur-xl"
          >
            <Icon size={18} className={cn("mt-0.5 shrink-0", iconColorMap[item.type])} />
            <span className="min-w-0 flex-1 break-words">{item.message}</span>
          </button>
        );
      })}
    </div>
  );
}
