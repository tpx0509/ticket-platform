/**
 * 模型价目表与计费换算。
 *
 * 价格来自 DeepSeek 官方文档（人民币 / 百万 tokens），2026-11 抓取：
 *   deepseek-flash   缓存命中 0.04 / 未命中 2 / 输出 8
 *   deepseek-v4-pro  缓存命中 0.30 / 未命中 9 / 输出 27
 * 空闲时段是高峰价的一半。高峰 = 北京时间周一至周五 9:00–12:00、14:00–18:00，
 * 其余时间（含周末、法定节假日）都算空闲。
 *
 * 价格会变，改这里一处就行；不要散落到业务代码里。
 */
export interface PriceTier {
  /** 元 / 百万 tokens，缓存命中 */
  cacheHit: number;
  /** 元 / 百万 tokens，缓存未命中 */
  cacheMiss: number;
  /** 元 / 百万 tokens，输出 */
  output: number;
}

/** 高峰时段价（空闲时段自动打五折） */
const PEAK_PRICES: Record<string, PriceTier> = {
  'deepseek-flash': { cacheHit: 0.04, cacheMiss: 2, output: 8 },
  'deepseek-v4-pro': { cacheHit: 0.3, cacheMiss: 9, output: 27 },
};

export const PRICED_MODELS = Object.keys(PEAK_PRICES) as [string, ...string[]];

/**
 * 是否处于高峰时段。
 *
 * 全部用 UTC 算：北京时间 = UTC+8，于是 9:00–12:00 就是 UTC 1:00–4:00。
 * 不要用本地时区 —— 容器里是 UTC，开发机是 +08，同一份代码会算出两种结果。
 */
export function isPeakHour(at: Date = new Date()): boolean {
  const day = at.getUTCDay(); // 0 = 周日
  if (day === 0 || day === 6) return false;
  const hour = at.getUTCHours() + at.getUTCMinutes() / 60;
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

export function priceOf(model: string, at: Date = new Date()): PriceTier | null {
  const peak = PEAK_PRICES[model];
  if (!peak) return null;
  if (isPeakHour(at)) return peak;
  return {
    cacheHit: peak.cacheHit / 2,
    cacheMiss: peak.cacheMiss / 2,
    output: peak.output / 2,
  };
}

export interface CostInput {
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** 命中缓存的输入 tokens，没返回就传 0，全部按未命中计价（宁可高估） */
  cacheHitTokens?: number;
  at?: Date;
}

/**
 * 算出本次调用的成本，单位是「微元」（1 元 = 1_000_000 微元），取整。
 *
 * 为什么不用浮点存钱：0.1 + 0.2 在二进制里不等于 0.3，几万次累加之后
 * 账单会和实际差出几分钱，而这几分钱没法解释。整数微元不会有这个问题。
 *
 * 换算很巧：价格是「元 / 百万 tokens」，成本元数 = tokens × 价格 ÷ 1e6，
 * 再乘 1e6 换成微元，正好等于 tokens × 价格 —— 除法和乘法互相抵消。
 */
export function estimateCostMicros(input: CostInput): number {
  const price = priceOf(input.model, input.at);
  if (!price) return 0;

  const hit = Math.min(input.cacheHitTokens ?? 0, input.promptTokens);
  const miss = input.promptTokens - hit;

  const micros = hit * price.cacheHit + miss * price.cacheMiss + input.completionTokens * price.output;
  return Math.round(micros);
}

/** 把微元格式化成给人看的人民币，保留 6 位小数（单次调用常常不到 1 分钱） */
export function formatCny(micros: number): string {
  return `¥${(micros / 1_000_000).toFixed(6)}`;
}
