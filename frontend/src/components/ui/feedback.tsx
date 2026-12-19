import type { ReactNode } from "react";

import { RiLoader4Line } from "@remixicon/react";

import { cn } from "@app/lib/utils";

export function Spinner({ className }: { className?: string }) {
  return <RiLoader4Line className={cn("animate-spin", className)} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("bg-surface-hover animate-pulse rounded-[var(--radius)]", className)} />;
}

interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ icon, title, description, action, className }: EmptyStateProps) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-6 py-16 text-center", className)}>
      {icon && (
        <div className="bg-surface text-ink-soft mb-4 flex h-14 w-14 items-center justify-center rounded-2xl">
          {icon}
        </div>
      )}
      <p className="text-ink text-base font-medium">{title}</p>
      {description && <p className="text-ink-soft mt-1.5 max-w-sm text-sm">{description}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
