import { Injectable, Logger } from '@nestjs/common';

import { AppError } from '../common/error-codes';
import { ConfigService } from '../config/config.service';

/**
 * 检索结果精排（rerank）。
 *
 * 它解决的问题，用一句话说：**向量检索只看「像不像」，不看「答不答」**。
 *
 * 向量检索是双塔结构 —— 问句算一个向量，段落算一个向量，两边各自算完再比余弦。
 * 好处是可以提前把全库向量算好、查询时只做距离计算，快；坏处是问句和段落
 * 从头到尾没有「互相看过」，模型不知道这段话能不能回答这个问题。
 * 典型翻车：「分页参数怎么写」和「深分页为什么慢」两段都讲 offset/limit，
 * 向量都算相关，但只有后者回答了「为什么慢」。
 *
 * rerank 是交叉编码器（cross-encoder）：把 query 和候选段落**拼成一条输入**
 * 送进模型，让注意力机制在两者之间来回看，直接输出一个相关性分数。
 * 准，但慢且贵 —— 每个候选都要单独过一次模型，不可能对全库做。
 *
 * 所以标准用法是两段式：
 *   向量检索负责「从一万条里捞出 20 条可能相关的」（召回，要快）
 *   rerank 负责「把这 20 条按能不能回答问题重新排」（精排，要准）
 *
 * 计价：0.5 元 / 百万 tokens（输入），官方模型概览 2026-12 抓取。
 * 一次 20 段 × 平均 600 token ≈ 12000 token ≈ ¥0.006，不到一分钱一次。
 *
 * 为什么用 qwen3.7-text-rerank 而不是更常见的 gte-rerank-v2：
 *   实测同一批真实文档片段（问「token 很快失效」），gte-rerank-v2 给正确段落
 *   0.1775、给另一段弱相关的 0.2902 —— 排序是错的，而且分数全挤在 0.13–0.29
 *   之间，差异只剩噪声。换成 qwen3.7 后正确段落 0.8618 排第一，区分度明显。
 *   另外 gte-rerank-v2 官方已公告 2026-05-30 下线。
 *   价格也更便宜（0.5 vs 0.8 元/百万），没有理由再用旧模型。
 */

const PRICE_PER_MTOKENS = 0.5;

/** DashScope 原生协议（不是 OpenAI 兼容协议），响应结构和 /embeddings 完全不同 */
interface RerankResponse {
  output?: { results?: { index?: number; relevance_score?: number }[] };
  usage?: { total_tokens?: number };
  /** 原生接口的错误体：{ code, message, request_id } */
  code?: string;
  message?: string;
  error?: { message?: string };
}

export interface RerankItem {
  /** 对应入参 documents 的下标 */
  index: number;
  /** 相关性分数，越大越相关。尺度与余弦不同，不要和向量分数混着比 */
  score: number;
}

export interface RerankResult {
  /** 已按分数倒序，长度 = topN（上游少返回几条也照实反映） */
  items: RerankItem[];
  tokens: number;
  model: string;
}

export interface RerankOptions {
  signal?: AbortSignal;
  /** topN：只保留前几名，默认全部返回（评估时需要看完整排名） */
  topN?: number;
  timeoutMs?: number;
  /** 默认不重试，理由见 rerank() 里的注释 */
  retries?: number;
}

@Injectable()
export class RerankService {
  private readonly logger = new Logger('Rerank');

  constructor(private readonly config: ConfigService) {}

  /**
   * key 与 embedding 共用一份：同一个百炼账号、同一个 key 就能同时调
   * text-embedding-v4 和 gte-rerank-v2，没必要让运维多配一个。
   * RERANK_API_KEY 只在「精排想单独用别的账号」时才需要填。
   */
  private get apiKey(): string | undefined {
    return this.config.get('RERANK_API_KEY') || this.config.get('EMBED_API_KEY');
  }

  /**
   * 可用 = 开关打开 且 有 key。
   * 调用方拿这个值决定「要不要多召回一些候选」，没配 key 时不该白召回 20 条。
   */
  get configured(): boolean {
    return this.config.get('RERANK_ENABLED') && Boolean(this.apiKey);
  }

  get model(): string {
    return this.config.get('RERANK_MODEL');
  }

  /** 向量阶段要召回多少条候选送给精排 */
  get candidates(): number {
    return this.config.get('RERANK_CANDIDATES');
  }

  /**
   * 精排分数的门槛。
   * 必须和余弦的 0.4 区分开：实测 qwen3.7-text-rerank 对能回答问题的段落
   * 给 0.74–1.00，对完全无关的问题（番茄炒蛋、春节放假）最高只给 0.43，
   * 0.5 正好落在这段空档里。套用余弦的 0.4 会放过「打印机」那类误命中。
   */
  get minScore(): number {
    return this.config.get('RERANK_MIN_SCORE');
  }

  /**
   * 给候选段落重新打分。
   *
   * 失败策略是**不重试、直接抛给调用方降级**，和 embedding 那边相反：
   *   - embedding 挂了就没有向量，检索根本无法进行，只能重试；
   *   - rerank 挂了，向量排序的结果还在手里，本来就是可用的，
   *     再等 5 秒重试只会让用户多等一个超时，换来一个「稍微准一点」的排序。
   * 检索是读路径，宁可这次不准，也不能这次没有。
   */
  async rerank(query: string, documents: string[], options: RerankOptions = {}): Promise<RerankResult> {
    if (documents.length === 0) {
      return { items: [], tokens: 0, model: this.model };
    }

    const apiKey = this.apiKey;
    if (!apiKey) {
      throw new AppError(
        'AI_NOT_CONFIGURED',
        '服务端未配置 RERANK_API_KEY（或 EMBED_API_KEY），精排不可用',
      );
    }

    // 注意这个 base 不是 OpenAI 兼容地址：rerank 只有原生协议，
    // 拼成 /compatible-mode/v1/services/... 会 404。
    const url = `${this.config.get('RERANK_BASE_URL').replace(/\/+$/, '')}/services/rerank/text-rerank/text-rerank`;
    const timeoutMs = options.timeoutMs ?? this.config.get('RERANK_TIMEOUT_MS');
    const retries = options.retries ?? 0;
    // **一定要把全部候选的分数都要回来**，不传 top_n。
    //
    // 试过传 top_n = 5，结果排序明显变差 —— 原因是 top_n 只回前 N 条，
    // 而下游是按 index 回查本地的候选数组；一旦上游返回的下标顺序/编号
    // 与入参不能严格对应（重编号、或只回子集），就会「A 段的分数安到 B 段头上」，
    // 结果看起来完全正常、只是排得莫名其妙，是这类代码最难查的一种错。
    // 全部要回来，自己 slice，账算得清。
    const signal = options.signal;

    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      let response: Response;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        response = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: this.model,
            input: { query, documents },
            parameters: {
              // 不回原文：原文我们自己有，回一遍只会让响应变大
              return_documents: false,
            },
          }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        // 调用方主动取消不算故障
        if (signal?.aborted) throw error;
        lastError =
          error instanceof Error && error.name === 'TimeoutError'
            ? new AppError('AI_UPSTREAM_FAILED', `精排服务超时（${timeoutMs}ms）`)
            : (error as Error);
        if (attempt === retries) break;
        continue;
      }

      if (!response.ok) {
        const raw = await response.text().catch(() => '');
        lastError = new AppError(
          'AI_UPSTREAM_FAILED',
          `精排服务返回 ${response.status}：${summarizeRerankError(raw) || '无错误信息'}`,
        );
        // 429/5xx 也不重试：调用方有向量结果可用，重试收益远小于延迟
        if (attempt === retries) break;
        continue;
      }

      const payload = (await response.json()) as RerankResponse;
      const rows = payload.output?.results;

      if (!Array.isArray(rows) || rows.length === 0) {
        throw new AppError(
          'AI_UPSTREAM_FAILED',
          `精排返回空结果：${summarizeRerankError(JSON.stringify(payload)) || '结构不符合预期'}`,
        );
      }

      // 上游已按分数倒序，但不能指望 —— 自己排一遍，顺便校验 index 合法。
      // 下标越界必须抛错：拿错下标就是把 A 段的分数安在 B 段头上，
      // 结果看起来完全正常，错得毫无痕迹。
      const items = rows
        .map((row) => {
          const index = row.index;
          const score = row.relevance_score;
          if (typeof index !== 'number' || index < 0 || index >= documents.length) {
            throw new AppError('AI_UPSTREAM_FAILED', `精排返回越界下标 ${String(index)}`);
          }
          return { index, score: typeof score === 'number' ? score : 0 };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, options.topN ?? documents.length);

      return { items, tokens: payload.usage?.total_tokens ?? 0, model: this.model };
    }

    throw lastError instanceof AppError
      ? lastError
      : new AppError('AI_UPSTREAM_FAILED', `精排服务不可用：${lastError?.message ?? '未知错误'}`);
  }
}

/** 计费换算：0.5 元 / 百万 tokens，乘 token 数直接得到微元 */
export function rerankCostMicros(tokens: number): number {
  return Math.round(tokens * PRICE_PER_MTOKENS);
}

/**
 * 原生协议的错误体是 `{ code, message, request_id }`，和 OpenAI 的
 * `{ error: { message } }` 不一样，两个都试一下。
 */
function summarizeRerankError(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as {
      code?: string;
      message?: string;
      error?: { message?: string };
    };
    const message = parsed.message ?? parsed.error?.message;
    if (message) return `${parsed.code ?? ''} ${message}`.trim().slice(0, 200);
  } catch {
    /* 不是 JSON，往下截断 */
  }
  return raw.replace(/\s+/g, ' ').slice(0, 200);
}
