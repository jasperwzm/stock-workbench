import { useEffect, useState } from 'react';
import { normalizeTheme, type Theme } from '../lib/theme';

/** 读取当前页面生效的主题（由 <html data-theme> 决定）。 */
export function readCurrentTheme(): Theme {
  if (typeof document === 'undefined') return 'light';
  return normalizeTheme(document.documentElement.dataset.theme) ?? 'light';
}

/** 订阅 <html data-theme> 的变化，供 React 岛刷新图表 / 预览配色。 */
export function useTheme(): Theme {
  const [theme, setTheme] = useState<Theme>(() => readCurrentTheme());

  useEffect(() => {
    const sync = () => setTheme(readCurrentTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  return theme;
}
