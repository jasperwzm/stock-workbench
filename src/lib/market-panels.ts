import manifest from '../../data/snapshots/manifest.json';
import fearGreed from '../../data/snapshots/fear-greed.json';

export type PanelStatus = 'live' | 'placeholder';

export interface PanelReading {
  title: string;
  text: string;
}

export interface PanelPlan {
  title: string;
  items: string[];
}

export interface MarketPanel {
  order: number;
  slug: string;
  name: string;
  /** 卡片上的一句话说明；也做面板页副标题 */
  tagline: string;
  status: PanelStatus;
  statusLabel: '已上数据' | '说明占位';
  intro: string;
  readings: PanelReading[];
  plans: PanelPlan[];
  /** 口径说明（底部口径区） */
  methods: string[];
  source: string;
  sourceUrl?: string;
  cutoff: string;
  /** 一期范围 / 不做的事（可选） */
  scopeNotes?: string[];
}

const CUTOFF = manifest.dataCutoff;

export const MARKET_PANELS: MarketPanel[] = [
  {
    order: 1,
    slug: 'fear-greed',
    name: '恐贪指数',
    tagline: '用 0–100 的读数，看当下市场情绪偏冷还是偏热。',
    status: 'live',
    statusLabel: '已上数据',
    intro:
      '恐贪指数把市场情绪压缩成一个 0–100 的读数：数值越高代表情绪越贪婪，越低代表越恐惧。本页只展示聚变智研口径下 A 股上证宏观恐贪的最新值——它是一个情绪快照，不是买卖信号。',
    readings: [
      {
        title: '看数值与状态',
        text: '0–100 的数值配上接口给出的状态文字一起看。数值越高，情绪越贪婪；越低，情绪越恐惧。本页的数值和状态来自同一份快照。',
      },
      {
        title: '看来源与日期',
        text: '不同机构的恐贪算法不同、数值不能跨来源直接比较。本页只用聚变智研这一套口径，并在下方标出来源和数据日期；它不是韭圈儿口径。',
      },
      {
        title: '一期只看最新值',
        text: '没有历史曲线、时段对比，也没有构成因子。它只说明数据截止日的情绪状态，不是回测结论，也不是交易信号。',
      },
    ],
    plans: [],
    methods: [
      '指标：A 股上证宏观恐贪最新值（0–100）与接口给出的状态文字。',
      '一期只做最新值快照，不做历史序列。',
      '口径来自聚变智研 FusionIntel，与韭圈儿的恐贪指数不是同一套，数值不混用。',
    ],
    source: '聚变智研 FusionIntel 公共接口（免 Key）',
    sourceUrl: 'https://fusionintel.net/docs',
    cutoff: fearGreed.date,
    scopeNotes: ['一期范围：只做最新值；历史曲线、时段对比、构成因子留待以后。'],
  },
  {
    order: 2,
    slug: 'sentiment',
    name: '情绪面板',
    tagline: '沪深 A 股涨跌家数与涨跌停家数，看市场广度的温度。',
    status: 'live',
    statusLabel: '已上数据',
    intro:
      '把沪深 A 股每天有多少只股票上涨、下跌、涨跌停摆在一起，看市场广度处在什么温度。它比指数点位更接近「大多数股票的感觉」。',
    readings: [
      {
        title: '顶部快照卡',
        text: '数据截止日当天的全市场家数：上涨 / 下跌 / 平盘、涨停 / 跌停，以及涨跌停比。这是最新交易日的截面，不是平均数。',
      },
      {
        title: '涨跌家数历史曲线',
        text: '每日上涨家数 vs 下跌家数。上涨家数多，说明多数股票在涨；下跌家数多，说明多数股票在跌。两条线放在同一张图里对照着看。',
      },
      {
        title: '涨停 / 跌停家数历史曲线',
        text: '涨停家数多说明短线情绪活跃，跌停家数多说明亏钱效应扩散。一期只做涨跌停家数，不做炸板率、连板家数。',
      },
      {
        title: '时间范围',
        text: '近 1 年（默认）/ 近 3 年 / 全部，以数据截止日为终点向前回溯，不按浏览器当天日期计算。',
      },
    ],
    plans: [],
    methods: [
      '范围：沪深 A 股（含 ST，不含北交所，剔除停牌）。',
      '历史段（2010 起）来自 baostock 快照；2026 年段来自通达信盘后包。',
      '涨停 / 跌停按数据源原始口径，不保证 ST、北交所统计完全一致。',
      '涨 / 平 / 跌：收盘价与上一交易日收盘价比较；平盘为收盘价等于前收盘价。',
    ],
    source: 'baostock 快照（2010 起）＋通达信日线盘后包（2026 年段）',
    cutoff: CUTOFF,
    scopeNotes: ['一期范围：快照卡 + 涨跌家数曲线 + 涨停跌停曲线；不做炸板率、连板家数等只有最新快照、没有历史的指标。'],
  },
  {
    order: 3,
    slug: 'valuation',
    name: '指数估值表',
    tagline: '宽基 / 行业指数的 PE、PB 与历史百分位，看贵不贵。',
    status: 'placeholder',
    statusLabel: '说明占位',
    intro:
      '把常见指数的估值放在同一张表里，用历史百分位看当前价格处在什么位置；计划覆盖 A 股 / 港股 / 美股宽基与行业指数。这个面板一期先说明准备看什么、计划放哪些指标，数据还没接入。',
    readings: [
      {
        title: 'PE / PB',
        text: '市盈率 / 市净率。周期行业（如证券）通常更适用 PB，其余多用 PE；计划给指数名、代码、估值值、历史百分位、历史最高 / 最低与 ROE。',
      },
      {
        title: '历史百分位',
        text: '当前估值在自身历史中的位置。低分位代表相对便宜，高分位代表相对贵；它只说明位置，不代表马上会涨或跌。',
      },
      {
        title: '表述口径',
        text: '计划写清数据区间（近 10 年，不满 10 年用全部历史）、A 股当日 / 非 A 股滞后一天，以及哪些是自算 PE-TTM、哪些是外部数据。',
      },
    ],
    plans: [
      {
        title: '表格',
        items: [
          '指数名 + 代码、PE 或 PB 值、历史百分位、历史最高 / 历史最低、ROE。',
          '分类筛选：股票 / 债券；全部 / 宽基 / 行业 / 主题 / 策略 / 全球。',
          '按百分位等排序；点指数看详情（可选）。',
          '用暖色系区分便宜 / 适中 / 贵（不使用涨跌语义的红绿）。',
        ],
      },
      {
        title: '待定项',
        items: ['指数清单与数据来源。', 'PB / ROE 的覆盖范围；创业板指 / 国证等是否属于 PE 不可得的情况。'],
      },
    ],
    methods: ['口径待定，暂未接入。', '已调研的候选来源（未接入）：a-stock-data 中证指数估值 / 指数日线；国证指数日线。'],
    source: '待定（一期未接入）',
    cutoff: '—',
  },
  {
    order: 4,
    slug: 'sector-heatmap',
    name: '板块热力图',
    tagline: '一张矩形树图，一眼看当天的行业 / 概念板块格局。',
    status: 'placeholder',
    statusLabel: '说明占位',
    intro:
      '用矩形树图一屏看全行业与概念板块：色块面积代表板块权重，颜色代表涨跌幅。计划做成复盘时一眼看当天板块格局的入口，一期先说明准备看什么、计划放哪些图表。',
    readings: [
      {
        title: '面积与颜色',
        text: '矩形树图的面积计划按板块权重（口径待定：成交额 / 市值 / 等权）；颜色按涨跌幅（红涨绿跌）。色块里直接写涨跌幅 + 板块名。',
      },
      {
        title: '行业与概念',
        text: '行业和概念两个口径都要做，可切换；行业分类用东财 / 申万 / 同花顺哪一套待定。',
      },
      {
        title: '时间周期',
        text: '计划支持切换当日 / 近 5 日 / 近 20 日 / 今年以来，具体周期范围待定。',
      },
    ],
    plans: [
      {
        title: '图表',
        items: [
          '矩形树图：面积 = 板块权重（待定），颜色 = 涨跌幅（红涨绿跌），色块内写涨跌幅 + 板块名。',
          '悬停提示（板块名、涨跌幅等）；行业 / 概念切换。',
          '可选时间周期：当日 / 近 5 日 / 近 20 日 / 今年以来（待定）。',
          '手机可看：双指缩放 / 横向滑动。',
        ],
      },
      {
        title: '待定项',
        items: ['面积按成交额、市值还是等权。', '行业分类用哪套；概念板块清单。'],
      },
    ],
    methods: ['口径待定，暂未接入。', '已调研的候选来源（未接入）：a-stock-data / 东财行业与概念涨跌幅、资金流。'],
    source: '待定（一期未接入）',
    cutoff: '—',
  },
  {
    order: 5,
    slug: 'panorama',
    name: '市场全景图',
    tagline: 'A 股市场宽度、动量与估值温度，一页看全市场。',
    status: 'placeholder',
    statusLabel: '说明占位',
    intro:
      '对标的是一页看全 A 股市场宽度与多项温度指标的全景图（大虾皮 · 指数整体研究）。一期先说明准备看什么、计划放哪些指标 / 图表，数据尚未接入。',
    readings: [
      {
        title: '市场宽度',
        text: '计划用 0–100 的刻度条显示。口径示例：先算各行业股价高于 20 日均线的股票占比，再对行业取平均（40% 和 80% → 60%）；具体口径待定。',
      },
      {
        title: '指标概览',
        text: '计划按趋势、情绪、估值三个维度，放市场宽度、恐贪指数、动量温度、均线占比、PB 温度；每个指标写清定义、单位和「不是上涨概率、不是买卖信号」。',
      },
      {
        title: '历史与对比',
        text: '计划提供历史走势、可叠加上证指数，以及指标 × 交易日的热力图；还计划有市场宽度雷达图（当日 vs 5 个交易日前）。',
      },
    ],
    plans: [
      {
        title: '顶部与当天读数',
        items: [
          '顶部：市场宽度数值 + 数据日期 + 更新说明（是否延迟）+ AI 解读。',
          '市场宽度 0–100 刻度条、较前一交易日变化（百分点）。',
          '按日期回看：近 1 个月（20 个交易日）各回看日期的数值 + 增减。',
          '市场宽度雷达图：当日 vs 5 个交易日前。',
        ],
      },
      {
        title: '指标与走势',
        items: [
          'A 股市场指标概览：市场宽度、恐贪指数、动量温度、均线占比（MA20 / MA60 / MA200）、PB 温度。',
          '历史走势：每项可选半年 / 1 年 / 2 年，叠加对照上证指数；热力图：行 = 指标、列 = 交易日。',
          '指标说明、读图方法、使用指南 + 常见问题（FAQ）。',
        ],
      },
      {
        title: '待定项',
        items: ['各指标（市场宽度、动量温度、PB 温度、均线占比、恐贪指数）的数据来源 / 计算口径。'],
      },
    ],
    methods: ['口径待定，暂未接入。', '已调研的候选来源（未接入）：大虾皮 API，或 a-stock-data + 自建口径。'],
    source: '待定（一期未接入）',
    cutoff: '—',
  },
  {
    order: 6,
    slug: 'temperature',
    name: '四市场温度计',
    tagline: 'A 股 · 恒生科技 · 纳斯达克 · 韩国，四个市场冷热并排看。',
    status: 'placeholder',
    statusLabel: '说明占位',
    intro:
      '给 A 股、恒生科技、纳斯达克、韩国四个市场各一个温度分数，并排看谁热谁冷。一期先说明准备看什么、计划放哪些指标 / 图表，温度算法和数据尚未接入。',
    readings: [
      {
        title: '温度分数怎么读',
        text: '计划按各市场自己的历史 min–max 刻度。数值越小 = 相对估值越高、短期过热（警惕回调）；数值越大 = 相对估值越低、过冷、有反弹机会。',
      },
      {
        title: '三档分区',
        text: '下 1/3 过热（警惕回调） / 中 1/3 温和（正常波动） / 上 1/3 过冷（反弹机会）；页面要写明口径与档位说明。',
      },
      {
        title: '四个市场',
        text: 'A 股、恒生科技、纳斯达克、韩国并排看（卡片 / 仪表盘）；韩国用哪个指数（KOSPI / KOSPI200）待定。',
      },
    ],
    plans: [
      {
        title: '图表',
        items: [
          '四个市场的温度分数卡片 / 仪表盘并排。',
          '每个市场的历史 min–max 刻度与三档分区标注。',
          '页面口径与档位说明。',
        ],
      },
      {
        title: '待定项',
        items: [
          '温度分数怎么算：估值 / 拥挤度 / 乖离 / 宽度 / 情绪等是否合成、怎么合成。',
          '韩国用哪个指数；历史起点（AlphaStar 从 2022-01-01 起算，我们的起点待定）。',
        ],
      },
    ],
    methods: ['口径待定，暂未接入。', '候选来源（未接入）：东财 / 腾讯 / Naver 指数行情；Tushare index_global；韩国补 Naver / KRX。'],
    source: '待定（一期未接入）',
    cutoff: '—',
  },
  {
    order: 7,
    slug: 'overall',
    name: '市场整体概况',
    tagline: 'AlphaStar 主面板那一页：一页看全 A 股的冷热与风格。',
    status: 'placeholder',
    statusLabel: '说明占位',
    intro:
      '对标的是一页看全 A 股市场冷热与风格的 AlphaStar 主面板：温度、相对强弱、估值、拥挤度、均线占比、两融与流动性等。一期先说明准备看什么、计划放哪些指标 / 图表，数据尚未接入。',
    readings: [
      {
        title: '定位',
        text: 'A 股市场指标，一页看懂股市的冷热与风格；计划每个交易日更新。与市场全景图有同类指标，一期先各自保留，不合并。',
      },
      {
        title: '几个关键视角',
        text: '风格（红利 vs 创业收益比、风险偏好）、估值（股债收益比）、拥挤度、均线占比、两融余额与流动性。',
      },
      {
        title: '分位参考线',
        text: '计划把全历史分位（如 90% / 10%、98% / 2%）、250 日滚动中位数、0 轴等直接标在图上。',
      },
    ],
    plans: [
      {
        title: '计划放的指标 / 图表',
        items: [
          '四市场温度计（A 股 · 恒生科技 · 纳斯达克 · 韩国）。',
          '红利 vs 创业收益比：中证红利 / 创业板指，窗口近 1 年 / 近 3 年 / 近 5 年 / 全部。',
          '创业板 BIAS(250)：250 日乖离率，配 90% / 10% 全历史分位虚线。',
          '股债收益比：1/PE vs 10 年 / 30 年国债收益率。',
          '市场拥挤度：top1% 个股成交额占全市场比例，配 250 日滚动中位数与 98% / 2% 分位。',
          '站上均线占比：MA50 / MA120 / MA250。',
          '两融余额与占比：融资融券余额（柱）+ 占 A 股总市值比例（线），周度取每周最后一个交易日。',
          '流动性 / 市场偏好：风险偏好（创业板指 / 中证红利 250 天变动率）、市场流动性（成交额相对 250 日均值偏离）。',
          '今年以来板块涨幅：全部行业按今年以来涨跌幅排序，默认展示最高 40 个。',
        ],
      },
      {
        title: '待定项',
        items: ['AlphaStar 主面板各指标的数据来源 / 计算口径（无公开 API，需按公开口径复刻或联系作者）。'],
      },
    ],
    methods: ['口径待定，暂未接入。', '候选来源（未接入）：a-stock-data 宏观利率端点；东财 / 官方数据。'],
    source: '待定（一期未接入）',
    cutoff: '—',
  },
  {
    order: 8,
    slug: 'us',
    name: '美股面板',
    tagline: '把标普 500 的估值，放回利率与盈利周期里看。',
    status: 'placeholder',
    statusLabel: '说明占位',
    intro:
      '把美股估值放在利率与盈利周期里看：用市盈率、席勒 PE、盈利与股息收益率、国债利率、通胀和 GDP，判断标普 500 估值所处的位置。它是长期历史坐标，不是买卖信号。一期先说明准备看什么、计划放哪些指标 / 图表，数据尚未接入。',
    readings: [
      {
        title: '顶部指标',
        text: '计划放「盈利收益率 − 10 年期国债收益率」：股票盈利回报相对无风险利率的粗略差异，注明不等同严格风险溢价。',
      },
      {
        title: '怎么读这页',
        text: '估值高意味着什么；盈利收益率低于国债收益率意味着什么；名义 vs 实际价格；名义 vs 实际 GDP。历史均值 / 中位数只是坐标，不能机械视为合理边界。',
      },
      {
        title: '价格与盈利',
        text: '计划放名义指数 vs 实际指数（按 CPI 调整为同购买力；价格指数不含股息，不能当总回报）。',
      },
    ],
    plans: [
      {
        title: '计划放的指标 / 图表',
        items: [
          '美股估值 4 个指标：PE、席勒 PE（CAPE，过去 10 年通胀调整平均盈利）、盈利收益率、股息收益率；时间窗口近 1 年 / 近 5 年 / 近 10 年 / 全部。',
          '国债利率：10 年期国债收益率。',
          '宏观环境：通胀与 GDP（名义 GDP vs 实际 GDP）、CPI。',
          '价格与盈利：名义指数 vs 实际指数。',
          '读法说明 4 条。',
        ],
      },
      {
        title: '待定项',
        items: ['数据源怎么接（Multpl / FRED 等）、指标口径确认。'],
      },
    ],
    methods: ['口径待定，暂未接入。', '候选来源（未接入）：FRED、Shiller / Yale、美国财政部、BLS / BEA、Tushare us_daily。'],
    source: '待定（一期未接入）',
    cutoff: '—',
  },
  {
    order: 9,
    slug: 'rps',
    name: '相对强度 RPS',
    tagline: '全市场个股的动量排行：RPS 越高，相对强度越靠前。',
    status: 'placeholder',
    statusLabel: '说明占位',
    intro:
      '把全市场个股的涨幅换成相对排名，用 RPS5 / 20 / 50 / 120 / 250 看趋势强度与近期动量。一期先说明准备看什么、计划放哪些指标 / 图表，数据尚未接入。',
    readings: [
      {
        title: 'RPS 怎么读',
        text: 'RPS 衡量个股涨幅在全市场的相对排名。RPS250 = 90 代表 250 日涨幅超过全市场 90% 的个股；长窗口看趋势强度，短窗口看近期动量变化。',
      },
      {
        title: '颜色',
        text: '分值 ≥90 为强势（红）、≤10 为弱势（绿）、其间中性；区间涨幅按红涨绿跌。这里的红绿属于强弱 / 涨跌语义。',
      },
      {
        title: '概览',
        text: '计划用 RPS 分值 ≥90 的个股家数做概览：这个数越大，强势股越多，市场动量环境越好。',
      },
    ],
    plans: [
      {
        title: '计划放的表与交互',
        items: [
          '速览表：代码、名称、RPS250 / RPS120 / RPS50 / RPS20 / RPS5、对应 250 / 120 / 50 / 20 / 5 日涨幅%。',
          '点列名排序、分页（上一页 / 下一页）。',
          '筛选：全部个股 / RPS250 ≥ 90 / RPS120 ≥ 90 / RPS50 ≥ 90 / RPS20 ≥ 90 / RPS5 ≥ 90。',
          '支持搜索、筛选、排序；数据每个交易日更新（计划）。',
        ],
      },
      {
        title: '待定项',
        items: ['数据来源 / 样本范围（全市场含不含科创板、北交所等）。'],
      },
    ],
    methods: ['口径待定，暂未接入。', '候选来源（未接入）：a-stock-data 腾讯全市场快照（最新日 5 / 10 / 20 / 60 日涨跌幅算横截面分位）；历史：Tushare / baostock / 通达信盘后包。'],
    source: '待定（一期未接入）',
    cutoff: '—',
  },
];

export function panelBySlug(slug: string): MarketPanel | undefined {
  return MARKET_PANELS.find((p) => p.slug === slug);
}

export const LIVE_PANELS = MARKET_PANELS.filter((p) => p.status === 'live');
export const PLACEHOLDER_PANELS = MARKET_PANELS.filter((p) => p.status === 'placeholder');

/** 给总览卡片 / 面板切换用（不把整段说明传到导航）。 */
export const PANEL_LINKS = MARKET_PANELS.map((p) => ({
  order: p.order,
  slug: p.slug,
  name: p.name,
  tagline: p.tagline,
  status: p.status,
  statusLabel: p.statusLabel,
  href: `/market/${p.slug}/`,
}));
