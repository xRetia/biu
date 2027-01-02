import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";

import { Image as HeroImage, type ImageProps } from "@heroui/react";
import { RiFileImageLine } from "@remixicon/react";
import { twMerge } from "tailwind-merge";

import { formatUrlProtocol } from "@/common/utils/url";

interface Props extends ImageProps {
  params?: string;
  /** 主图与其参数图都加载失败时的兜底地址（如分P封面回退到视频主封面） */
  fallbackSrc?: string;
  emptyPlaceholder?: React.ReactNode;
}

const Image = ({ params, width, height, src, fallbackSrc, className, emptyPlaceholder, style, ...rest }: Props) => {
  const [failedCount, setFailedCount] = useState(0);
  const formatSrc = formatUrlProtocol(src);

  // HeroUI Image 只把 height 写进 img 的行内样式，width 仅作为 width 属性下发（<img width="100%"> 是非法值会被浏览器忽略），
  // 不转样式的话百分比宽度会退化成自然宽度——封面比容器窄时（如方形封面放进固定 140px 高的卡片）就贴在左上角。
  const mergedStyle = useMemo(() => {
    const percentStyle: CSSProperties = {};
    if (typeof width === "string" && width.includes("%")) percentStyle.width = width;
    if (typeof height === "string" && height.includes("%")) percentStyle.height = height;
    return { ...percentStyle, ...style };
  }, [width, height, style]);

  // HeroUI useImage 的 effect 依赖含 onError，内联箭头函数会让每次父组件重渲染
  // 都重新 new Image() 请求同一个地址；对 404 封面就是高频重试循环
  const handleError = useCallback(() => setFailedCount(count => count + 1), []);

  // 失败候选链：带压缩参数的图（如 @672w_378h_1c.avif 转发失败）→ 原图 → fallbackSrc
  const candidates = useMemo(() => {
    if (!formatSrc) return [];
    const list: string[] = [];
    if (params && formatSrc.includes("/bfs/") && !formatSrc.includes("@")) {
      list.push(`${formatSrc}@${params}`);
    }
    list.push(formatSrc);
    if (fallbackSrc && !list.includes(fallbackSrc)) list.push(fallbackSrc);
    return list;
  }, [formatSrc, params, fallbackSrc]);

  const currentSrc = candidates[failedCount];

  // 失败状态不能跨源保留：换歌/换封面后要从第一候选重新开始
  useEffect(() => {
    setFailedCount(0);
  }, [formatSrc, fallbackSrc]);

  if (!src || currentSrc === undefined) {
    return (
      <div
        className={twMerge("border-content2 flex h-full items-center justify-center rounded-md border", className)}
        style={{ width, height, ...style }}
      >
        {emptyPlaceholder || <RiFileImageLine size="40%" className="text-default-500" />}
      </div>
    );
  }

  return (
    <HeroImage
      width={width}
      height={height}
      src={currentSrc}
      onError={handleError}
      className={twMerge("object-cover", className)}
      style={mergedStyle}
      {...rest}
    />
  );
};

export default Image;
