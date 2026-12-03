/**
 * 判断滚轮事件是否应由卡片内部的滚动组件消费(多行输入、列表、输出区等)。
 * 只有指针下的组件在该方向上确实还能滚动时才返回 true;
 * 其余情况交给画布(缩放/平移),这样卡片本身不会阻塞画布手势。
 */
export function innerScrollWantsWheel(e: WheelEvent, stopAt: HTMLElement, skip?: HTMLElement): boolean {
  if (e.ctrlKey || e.metaKey) return false;
  if (e.deltaY === 0 || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return false;
  for (let n = e.target as HTMLElement | null; n && n !== stopAt; n = n.parentElement) {
    if (n === skip) continue;
    if (n.scrollHeight <= n.clientHeight + 1) continue;
    const oy = getComputedStyle(n).overflowY;
    if (oy !== "auto" && oy !== "scroll") continue;
    const atTop = n.scrollTop <= 0;
    const atBottom = n.scrollTop + n.clientHeight >= n.scrollHeight - 1;
    if (e.deltaY < 0 ? !atTop : !atBottom) return true;
  }
  return false;
}
