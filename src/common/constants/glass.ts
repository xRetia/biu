/** 弹出菜单/面板统一毛玻璃样式 */
// 浅色主题下弹层底色接近页面背景，白/10 的边框基本隐形（issue#7 的截图就是这种状态），
// 浅色侧换成 default-300/60 的浅灰 1px 边界；深色侧白/5 在深底上可见，保持不变
export const glassMenuClassName =
  "glass-menu bg-background/70 backdrop-blur-2xl backdrop-saturate-150 border border-default-300/60 dark:border-white/5";

/** 全屏播放器内弹出面板毛玻璃样式（深色辉光背景专用） */
export const glassMenuClassNameDark = "glass-menu bg-white/10 backdrop-blur-md ring-1 ring-white/12";
