/** 并发执行工具 */

/**
 * 以固定并发数执行任务数组，返回结果与任务同序。
 * 用于批量网络请求（如外部歌单匹配的全站搜索、收藏夹批量写入）时限制并发，避免触发风控。
 */
export async function runBounded<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
  onProgress?: (done: number) => void,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  let doneCount = 0;

  async function worker() {
    while (nextIndex < tasks.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await tasks[currentIndex]();
      doneCount += 1;
      onProgress?.(doneCount);
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, tasks.length)) }, worker));
  return results;
}
