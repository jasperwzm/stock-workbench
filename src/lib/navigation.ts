import { MARKET_PANELS } from './market-panels';

export interface NavChild {
  label: string;
  href: string;
  hint?: string;
  order?: number;
}

export interface NavItem {
  key: string;
  label: string;
  href: string;
  /** 用这些站内路径前缀判断当前栏目是否高亮 */
  match: string[];
  children?: NavChild[];
}

/**
 * 顶部一级导航 + 二级菜单的唯一来源。
 * 桌面下拉、手机抽屉、面包屑都用这一份，不要各写一套。
 */
export const NAV_ITEMS: NavItem[] = [
  {
    key: 'market',
    label: '市场环境',
    href: '/market/',
    match: ['/market'],
    children: MARKET_PANELS.map((p) => ({
      label: p.name,
      href: `/market/${p.slug}/`,
      hint: p.statusLabel,
      order: p.order,
    })),
  },
  {
    key: 'strategy',
    label: '策略',
    href: '/strategy/stronger/',
    match: ['/strategy'],
    children: [{ label: '强更强', href: '/strategy/stronger/', hint: '只读说明' }],
  },
  {
    key: 'review',
    label: '复盘',
    href: '/review/',
    match: ['/review'],
  },
  {
    key: 'tools',
    label: '工具',
    href: '/tools/screener/',
    match: ['/tools'],
    children: [{ label: '筛选台', href: '/tools/screener/', hint: '指数均线年度筛选' }],
  },
  {
    key: 'knowledge',
    label: '知识库',
    href: '/notes/',
    match: ['/notes', '/essays', '/bookshelf', '/tech'],
    children: [
      { label: '读书笔记', href: '/notes/', hint: '按书归档' },
      { label: '随笔', href: '/essays/', hint: '随手记一段' },
      { label: '书单', href: '/bookshelf/', hint: '在读 → 想读 → 已读' },
      { label: '技术分析', href: '/tech/', hint: '按主题沉淀' },
    ],
  },
];

/** 当前（去 base 的）路径是否落在某个导航项的匹配范围内。 */
export function isNavItemActive(currentPath: string, item: NavItem): boolean {
  const cur = currentPath.replace(/\/+$/, '') || '/';
  return item.match.some((prefix) => {
    const p = prefix.replace(/\/+$/, '') || '/';
    return cur === p || cur.startsWith(`${p}/`);
  });
}
