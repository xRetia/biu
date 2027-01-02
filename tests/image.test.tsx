import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "vitest";

import Image from "@/components/image";

describe("统一封面组件的尺寸处理", () => {
  test("百分比宽度转成行内样式，避免退化为自然宽度贴左上角", () => {
    const html = renderToStaticMarkup(
      <Image removeWrapper radius="md" src="https://i0.hdslb.com/bfs/archive/cover.jpg" width="100%" height={140} />,
    );

    expect(html).toContain("width:100%");
    expect(html).toContain("height:140px");
    expect(html).toContain("object-cover");
  });

  test("百分比宽高都转成行内样式", () => {
    const html = renderToStaticMarkup(
      <Image
        removeWrapper
        src="https://i0.hdslb.com/bfs/archive/cover.jpg"
        width="100%"
        height="100%"
        className="m-0"
      />,
    );

    expect(html).toContain("width:100%");
    expect(html).toContain("height:100%");
  });

  test("数字尺寸仍按属性下发，不额外注入宽度样式", () => {
    const html = renderToStaticMarkup(
      <Image src="https://i0.hdslb.com/bfs/archive/cover.jpg" width={56} height={56} />,
    );

    const img = html.match(/<img[^>]*>/)![0];
    expect(img).toContain('width="56"');
    expect(img).toContain("object-cover");
    const styleAttr = img.match(/style="([^"]*)"/)?.[1] ?? "";
    expect(styleAttr).toContain("height:56px");
    expect(styleAttr).not.toContain("width");
  });

  test("无封面时渲染居中占位而不是破图", () => {
    const html = renderToStaticMarkup(<Image src="" width={56} height={56} />);

    expect(html).not.toContain("<img");
    expect(html).toContain("items-center justify-center");
  });
});
