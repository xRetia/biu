import { describe, expect, test } from "vitest";

import { formatElectronAcceleratorForDisplay, mapKeyToElectronAccelerator } from "@/common/utils/shortcut";

const keyEvent = (init: {
  code?: string;
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}) =>
  ({
    altKey: init.altKey ?? false,
    code: init.code ?? "",
    ctrlKey: init.ctrlKey ?? false,
    key: init.key,
    metaKey: init.metaKey ?? false,
    shiftKey: init.shiftKey ?? false,
  }) as any;

describe("mapKeyToElectronAccelerator", () => {
  test("单键保留原键名，不强制修饰键", () => {
    expect(mapKeyToElectronAccelerator(keyEvent({ code: "F5", key: "F5" }))).toBe("F5");
    expect(mapKeyToElectronAccelerator(keyEvent({ code: "Space", key: " " }))).toBe("Space");
  });

  test("方向键与修饰键组合", () => {
    expect(
      mapKeyToElectronAccelerator(keyEvent({ code: "ArrowLeft", ctrlKey: true, key: "ArrowLeft", altKey: true })),
    ).toBe("CommandOrControl+Alt+Left");
  });

  test("主键盘加号映射为 Equal", () => {
    expect(mapKeyToElectronAccelerator(keyEvent({ code: "Equal", key: "=" }))).toBe("Equal");
    expect(mapKeyToElectronAccelerator(keyEvent({ code: "Equal", key: "+", shiftKey: true }))).toBe("Shift+Equal");
  });

  test("小键盘加号映射为 NumpadAdd", () => {
    expect(mapKeyToElectronAccelerator(keyEvent({ code: "NumpadAdd", key: "+" }))).toBe("NumpadAdd");
  });

  test("只按修饰键不生成快捷键", () => {
    expect(mapKeyToElectronAccelerator(keyEvent({ code: "ControlLeft", key: "Control" }))).toBeNull();
  });
});

describe("formatElectronAcceleratorForDisplay", () => {
  test("加号键显示为 +", () => {
    expect(formatElectronAcceleratorForDisplay("Shift+Equal", "windows")).toBe("Shift+=");
    expect(formatElectronAcceleratorForDisplay("NumpadAdd", "windows")).toBe("+");
  });
});
