import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { cn } from "@app/lib/utils";

interface SliderProps {
  value: number;
  onChange?: (value: number) => void;
  onCommit?: (value: number) => void;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

export function Slider({ value, onChange, onCommit, disabled, className, ariaLabel }: SliderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [dragValue, setDragValue] = useState(0);

  const current = clamp01(dragging ? dragValue : value);

  const ratioFromEvent = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return 0;
    return clamp01((clientX - rect.left) / rect.width);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const ratio = ratioFromEvent(event.clientX);
    setDragging(true);
    setDragValue(ratio);
    onChange?.(ratio);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging || disabled) return;
    const ratio = ratioFromEvent(event.clientX);
    setDragValue(ratio);
    onChange?.(ratio);
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging || disabled) return;
    const ratio = ratioFromEvent(event.clientX);
    setDragging(false);
    setDragValue(ratio);
    onChange?.(ratio);
    onCommit?.(ratio);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = 0.02;

    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const next = clamp01(current + (event.key === "ArrowRight" ? step : -step));
      onChange?.(next);
      onCommit?.(next);
    }
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(current * 100)}
      aria-disabled={disabled}
      className={cn(
        "group relative flex h-4 w-full touch-none items-center outline-none",
        disabled ? "cursor-default opacity-50" : "cursor-pointer",
        className,
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => setDragging(false)}
      onKeyDown={handleKeyDown}
    >
      <div className="bg-surface-hover h-1 w-full overflow-hidden rounded-full">
        <div
          className="bg-brand/75 h-full rounded-full transition-[width] duration-75"
          style={{ width: `${current * 100}%` }}
        />
      </div>
      <div
        className={cn(
          "bg-brand pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full shadow-[0_0_0_3px_color-mix(in_srgb,var(--brand)_25%,transparent)] transition-opacity",
          dragging ? "opacity-100" : "opacity-0 group-hover:opacity-100",
        )}
        style={{ left: `${current * 100}%` }}
      />
    </div>
  );
}
