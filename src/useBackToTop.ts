// 「回到顶部」公共逻辑：滚动超过阈值才显示按钮；点击平滑回顶（遵守减少动效偏好）。
// 右栏对话流和历史列表共用，避免两处各写一份。
import { useCallback, useEffect, useState, type RefObject } from 'react';

const THRESHOLD = 400;

export function scrollBehaviorPref(): ScrollBehavior {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

/**
 * @param ref 滚动容器的 ref（可以传已有的 ref，避免同一容器绑两个 ref）
 * @param resetDeps 这些值变化时（切模式/搜索）滚回顶部并收起按钮
 */
export function useBackToTop<T extends HTMLElement>(ref: RefObject<T | null>, resetDeps: unknown[] = []) {
  const [showTop, setShowTop] = useState(false);

  const onScroll = useCallback((e: { currentTarget: HTMLElement }) => {
    setShowTop(e.currentTarget.scrollTop > THRESHOLD);
  }, []);

  const scrollToTop = useCallback(() => {
    ref.current?.scrollTo({ top: 0, behavior: scrollBehaviorPref() });
  }, [ref]);

  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = 0;
    setShowTop(false);
    // resetDeps 由调用方显式给出，这里就是要按它触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, resetDeps);

  return { showTop, onScroll, scrollToTop };
}
