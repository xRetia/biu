import type { ConfigThemes } from "@heroui/react";

export const Themes: ConfigThemes = {
  dark: {
    extend: "dark",
    colors: {
      background: "#14151a",
      primary: {
        DEFAULT: "#7fc79a",
        foreground: "#14151a",
      },
      focus: "#7fc79a",
    },
  },
  light: {
    extend: "light",
    colors: {
      background: "#f6f7f5",
      primary: {
        DEFAULT: "#5a9e7c",
        foreground: "#000000",
      },
      focus: "#5a9e7c",
    },
  },
};
