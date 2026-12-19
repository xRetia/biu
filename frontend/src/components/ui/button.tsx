import type { ButtonHTMLAttributes } from "react";

import { cn } from "@app/lib/utils";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "solid" | "ghost" | "outline" | "subtle";
  size?: "sm" | "md" | "lg";
}

const variantClass = {
  solid: "bg-brand text-brand-ink hover:brightness-110 active:brightness-95",
  ghost: "text-ink-soft hover:bg-surface-hover hover:text-ink",
  outline: "border border-line text-ink hover:bg-surface-hover",
  subtle: "bg-surface text-ink hover:bg-surface-hover",
};

const sizeClass = {
  sm: "h-8 px-3 text-xs",
  md: "h-9 px-4 text-sm",
  lg: "h-10 px-5 text-sm",
};

export function Button({ variant = "solid", size = "md", className, type = "button", ...props }: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "app-no-drag inline-flex items-center justify-center gap-2 rounded-[var(--radius)] font-medium transition select-none disabled:pointer-events-none disabled:opacity-45",
        variantClass[variant],
        sizeClass[size],
        className,
      )}
      {...props}
    />
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
  size?: "sm" | "md" | "lg";
}

const iconSizeClass = {
  sm: "h-7 w-7",
  md: "h-9 w-9",
  lg: "h-11 w-11",
};

export function IconButton({ active, size = "md", className, type = "button", ...props }: IconButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "app-no-drag text-ink-soft hover:bg-surface-hover hover:text-ink inline-flex shrink-0 items-center justify-center rounded-full transition select-none disabled:pointer-events-none disabled:opacity-40",
        iconSizeClass[size],
        active && "bg-brand/12 text-brand hover:bg-brand/18 hover:text-brand",
        className,
      )}
      {...props}
    />
  );
}
