import { Injectable, Logger } from '@nestjs/common';

import { AppError } from '../common/error-codes';
import { ConfigService } from '../config/config.service';

/**
 * 文本向量化。
 *
 * 只做一件事：把一批文本换成等量的向量数组。切块、入库、检索都不在这里。
 *
 * 为什么单独一个 service 而不是塞进 ai.service：
 *   1. 它打的是**另一个厂商**的接口（对话是 DeepSeek，向量是阿里云百炼），
 *      配置、超时、限流、计价都不一样，混在一起迟早互相牵连；
 *   2. 灌库脚本要在没有 HTTP 请求的情况下用它，必须能被 Nest 容器直接取出。
 *
 * 一个绕不开的事实：**换 embedding 模型 = 全库向量作废**。
 * 不同模型训练出的向量空间互不可比，A 模型算出的向量和 B 模型算出的向量
 * 算余弦距离，得到的数字没有意义（而且不会报错，只是检索结果全乱）。
 * 所以模型名和维度必须固定，换模型时唯一正确的做法是整库重灌。
 * 代码里能做的防线是：返回维度与配置不符就抛错，不让脏数据进库。
 */

/**
 * DashScope text-embedding-v4：0.000514 元 / 千 tokens，即 0.514 元 / 百万。
 * 价格来自官方模型概览（2026-12 抓取）。和对话价目表一样，只在这里改一处。
 */
const PRICE_PER_MTOKENS = 0.514;

/** 上游返回里我们只关心这些字段 */
interface EmbeddingResponse {
  data?: { index?: number; embedding?: number[] }[];
  usage?: { total_tokens?: number };
  error?: { message?: string };
}

export interface EmbedResult {
  vectors: number[][];
  /** 上游报的 token 数；上游没给时按字符数粗估 */
  tokens: number;
  model: string;
  /** 分了几批请求，用来判断有没有触发批量上限 */
  batches: number;
}

export interface EmbedOptions {
  signal?: AbortSignal;
  /** 单批超时，默认 EMBED_TIMEOUT_MS（灌库场景） */
  timeoutMs?: number;
  /** 失败后最多再重试几次，默认 3（共 4 次尝试） */
  retries?: number;
}

@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger('Embedding');

  constructor(private readonly config: ConfigService) {}

  /** 没配 key 时调用方应当直接给用户一个明确的 503，而不是发一个必然 401 的请求 */
  get configured(): boolean {
    return Boolean(this.config.get('EMBED_API_KEY'));
  }

  get model(): string {
    return this.config.get('EMBED_MODEL');
  }

  get dim(): number {
    return this.config.get('EMBED_DIM');
  }

  /**
   * 把文本批量向量化。返回顺序与入参严格一一对应。
   *
   * 为什么由这里负责分批：各家批量上限不同（DashScope 是 10 条），
   * 调用方按「一篇文档几百个 chunk」的粒度传进来就行，不该关心这个数字。
   */
  async embed(texts: string[], options: EmbedOptions = {}): Promise<EmbedResult> {
    if (texts.length === 0) {
      return { vectors: [], tokens: 0, model: this.model, batches: 0 };
    }

    const apiKey = this.config.get('EMBED_API_KEY');
    if (!apiKey) {
      throw new AppError(
        'AI_NOT_CONFIGURED',
        '服务端未配置 EMBED_API_KEY，知识库检索暂不可用（灌库与查询都需要它）',
      );
    }

    const batchSize = this.config.get('EMBED_BATCH_SIZE');
    const vectors: number[][] = new Array(texts.length);
    let tokens = 0;
    let batches = 0;

    for (let start = 0; start < texts.length; start += batchSize) {
      const slice = texts.slice(start, start + batchSize);
      const result = await this.embedBatch(slice, apiKey, options);

      // 上游按 index 标注位置，理论上顺序一致，但不能赌 —— 拼错一位，
      // 就是「A 段的内容配上 B 段的向量」，检索出来驴唇不对马嘴且毫无报错。
      for (let i = 0; i < slice.length; i++) {
        vectors[start + i] = result.vectors[i] as number[];
      }
      tokens += result.tokens;
      batches++;
    }

    return { vectors, tokens, model: this.model, batches };
  }

  /**
   * 检索专用入口：一条问句，短超时、只重试一次。
   *
   * 为什么不复用 embed 的默认值：灌库是后台任务，单批慢 30s 无所谓；
   * 检索是用户盯着页面等，同样的 30s 就是「点了没反应」。
   * 两者的合理超时差一个数量级，所以入口也分开，避免以后有人图省事直接调 embed。
   */
  async embedQuery(text: string, signal?: AbortSignal): Promise<EmbedResult> {
    return this.embed([text], {
      signal,
      timeoutMs: this.config.get('EMBED_QUERY_TIMEOUT_MS'),
      retries: 1,
    });
  }

  /** 单批请求，失败按「可重试 / 不可重试」分开处理 */
  private async embedBatch(
    texts: string[],
    apiKey: string,
    options: EmbedOptions,
  ): Promise<{ vectors: number[][]; tokens: number }> {
    const url = `${this.config.get('EMBED_BASE_URL').replace(/\/+$/, '')}/embeddings`;
    const timeoutMs = options.timeoutMs ?? this.config.get('EMBED_TIMEOUT_MS');
    const retries = options.retries ?? 3;
    const signal = options.signal;

    // 400/401/403 这类错误重试一百次也是同样的结果，只会多花时间和配额；
    // 429 是限流、5xx 是上游抖动，这两种值得等一会儿再试。
    const retryable = [429, 500, 502, 503, 504];
    const delays = [300, 900, 2_000];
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
            input: texts,
            // 显式指定维度：不传的话取模型默认值（v4 是 2048），
            // 与 kb_chunks 的 vector(1024) 对不上，写入时才会报错。
            dimensions: this.dim,
            encoding_format: 'float',
          }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        // 调用方主动取消（关页面、Ctrl+C）不该被当成故障重试
        if (signal?.aborted) throw error;

        // 只有网络层错误值得重试：超时是 TimeoutError，连不上/DNS 失败是
        // fetch failed（TypeError）。其余异常说明是我们的代码问题，重试没用。
        const name = (error as Error)?.name;
        if (!(error instanceof TypeError) && name !== 'TimeoutError') throw error;

        lastError = error as Error;
        if (attempt === retries) break;
        const wait = delays[attempt] ?? 1_000;
        this.logger.warn(`向量服务网络异常，${wait}ms 后重试：${lastError.message}`);
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }

      if (!response.ok) {
        const raw = await response.text().catch(() => '');
        const detail = summarizeEmbeddingError(raw);
        const error = new AppError(
          'AI_UPSTREAM_FAILED',
          `向量服务返回 ${response.status}${detail ? `：${detail}` : ''}`,
        );
        // 4xx 里除了 429 都是「这次请求本身有问题」，重试不会变对
        if (!retryable.includes(response.status) || attempt === retries) throw error;

        lastError = error;
        const wait = delays[attempt] ?? 1_000;
        this.logger.warn(`向量服务限流/异常（${response.status}），${wait}ms 后重试`);
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }

      const payload = (await response.json()) as EmbeddingResponse;
      const rows = [...(payload.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

      if (rows.length !== texts.length) {
        throw new AppError(
          'AI_UPSTREAM_FAILED',
          `向量服务返回 ${rows.length} 条，期望 ${texts.length} 条`,
        );
      }

      const vectors = rows.map((row, i) => {
        const vector = row.embedding;
        if (!Array.isArray(vector) || vector.length !== this.dim) {
          throw new AppError(
            'AI_UPSTREAM_FAILED',
            `向量维度与配置不符：第 ${i} 条返回 ${vector?.length ?? 0} 维，` +
              `EMBED_DIM=${this.dim}。换模型后必须整库重灌，不能混用。`,
          );
        }
        return vector;
      });

      return { vectors, tokens: payload.usage?.total_tokens ?? 0 };
    }

    throw lastError instanceof AppError
      ? lastError
      : new AppError('AI_UPSTREAM_FAILED', `向量服务不可用：${lastError?.message ?? '未知错误'}`);
  }
}

/** 计费换算：价格是「元 / 百万 tokens」，乘 token 数正好得到微元 */
export function embeddingCostMicros(tokens: number): number {
  return Math.round(tokens * PRICE_PER_MTOKENS);
}

/**
 * 上游错误体可能是 JSON 也可能是 HTML。
 * 这里刻意不复用 sse.ts 的 summarize：那个用于对话流（OpenAI 格式），
 * 这个是 embedding 接口，错误结构未必相同，先按同一套规则取 message 即可。
 */
function summarizeEmbeddingError(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string }; message?: string };
    const message = parsed.error?.message ?? parsed.message;
    if (message) return message.slice(0, 200);
  } catch {
    /* 不是 JSON，往下截断 */
  }
  return raw.replace(/\s+/g, ' ').slice(0, 200);
}
