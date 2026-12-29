import { Button, Tooltip, type ButtonProps, type TooltipProps } from "@heroui/react";
import { twMerge } from "tailwind-merge";

interface Props extends Omit<ButtonProps, "startContent"> {
  tooltip?: React.ReactNode;
  tooltipProps?: TooltipProps;
}

const IconButton = ({ tooltip, tooltipProps, children, className, variant = "light", ...props }: Props) => {
  // solid 变体保留背景，其余变体 hover 保持 flat 默认变浅 + 文字强调色
  const isSolid = variant === "solid";
  const button = (
    <Button
      isIconOnly
      radius="md"
      size="sm"
      className={twMerge(
        isSolid ? "!px-0 text-inherit hover:opacity-85" : "hover:text-primary !px-0 text-inherit",
        className,
      )}
      variant={variant}
      {...props}
    >
      {children}
    </Button>
  );

  if (tooltip) {
    return (
      <Tooltip
        closeDelay={150}
        content={tooltip}
        // 纯文字提示不参与命中测试，避免弹层边缘与按钮重叠时反复触发 hover 进出
        classNames={{ base: "pointer-events-none", content: "pointer-events-none" }}
        {...tooltipProps}
      >
        {/* 始终用 span 包裹：禁用态按钮自带 pointer-events-none 需借 span 触发 Tooltip，
            且固定触发元素类型可避免 isDisabled 切换时 Tooltip 重建与入场动画重放 */}
        <span className="inline-flex" tabIndex={-1}>
          {button}
        </span>
      </Tooltip>
    );
  }

  return button;
};

export default IconButton;
