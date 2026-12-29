/**
 * 两次重绘之间的最小间隔（毫秒）。
 * requestAnimationFrame 是按显示器刷新率发帧的，固定按 90 FPS 门控，避免在高刷屏上无谓重绘。
 */
export function getFrameIntervalMs(): number {
  return 1000 / 90;
}
