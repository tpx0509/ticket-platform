import { Injectable, Logger } from '@nestjs/common';

import { ConfigService } from '../config/config.service';
import { AppError } from '../common/error-codes';
import { PrismaService } from '../infra/prisma/prisma.service';
import type { ChatEvent, ChatRequest } from './ai.schema';
import { estimateCostMicros } from './pricing';

/** 上游返回的 usage 结构，只取我们计费需要的字段 */
interface UpstreamUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

@Injectable()
export class AiService {
  private readonly logger = new Logger('AI');

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * 把一次对话请求转发给上游模型，边收边把增量交给调用方。
   *
   * 为什么服务端做代理而不是让浏览器直接打 DeepSeek：
   *   1. API Key 只在服务端，浏览器里放 key 等于公开送人；
   *   2. 计费、限流、审计都在自己的库里，换模型只改一个环境变量；
   *   3. 浏览器直连会被 CORS 挡住（DeepSeek 不给你改 Access-Control 头）。
   *
   * 注意：这里不做「消息裁剪」。前端传多少条就转发多少条，超出上限由 schema 拦掉。
   */
  async streamChat(
    orgId: string,
    input: ChatRequest,
    emit: (event: ChatEvent) => void,
    clientSignal: AbortSignal,
  ): Promise<void> {
    const apiKey = this.config.get('LLM_API_KEY');
    if (!apiKey) {
      // 配了 key 才能用。这里必须是 503 而不是 500：它是运维配置问题，
      // 不是代码 bug，重启前需要人去补配置。
      throw new AppError('AI_NOT_CONFIGURED', '服务端未配置 LLM_API_KEY，AI 功能暂不可用');
    }

    const model = input.model ?? this.config.get('LLM_CHAT_MODEL');
    const url = `${this.config.get('LLM_BASE_URL').replace(/\/+$/, '')}/chat/completions`;
    const started = Date.now();

    // 客户端断开（关页面、点停止）和上游超时都要能中断请求。
    // 不中断的话，用户已经走了，服务端还在为一个没人看的回答付钱。
    const controller = new AbortController();
    const timeoutMs = this.config.get('LLM_TIMEOUT_MS');
    const timer = setTimeout(() => controller.abort(new Error('上游超时')), timeoutMs);
    const abortFromClient = (): void => controller.abort(new Error('客户端已断开'));
    if (clientSignal.aborted) abortFromClient();
    else clientSignal.addEventListener('abort', abortFromClient, { once: true });

    let promptTokens = 0;
    let completionTokens = 0;
    let cacheHitTokens = 0;
    let status: 'success' | 'aborted' | 'error' = 'success';
    let failure: string | null = null;
    /** 非空就在记完账之后抛给 controller，二者顺序不能反 */
    let upstreamError: AppError | null = null;

    try {
      const upstream = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model,
          messages: input.messages,
          stream: true,
          // 不加这个，流式响应里根本不带 usage，等于算不出钱
          stream_options: { include_usage: true },
          ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
          ...(input.maxTokens === undefined ? {} : { max_tokens: input.maxTokens }),
        }),
        signal: controller.signal,
      });

      if (!upstream.ok || !upstream.body) {
        const raw = await upstream.text().catch(() => '');
        throw new AppError(
          'AI_UPSTREAM_FAILED',
          `模型服务返回 ${upstream.status}${summarize(raw) ? `：${summarize(raw)}` : ''}`,
        );
      }

      for await (const payload of readSseData(upstream.body)) {
        if (payload === '[DONE]') break;
        let chunk: {
          choices?: { delta?: { content?: string | null; reasoning_content?: string | null } }[];
          usage?: UpstreamUsage | null;
        };
        try {
          chunk = JSON.parse(payload);
        } catch {
          // 上游偶尔会插一行非 JSON 的保活内容，丢掉继续，不要因为一行坏数据打断整段回答
          continue;
        }

        const delta = chunk.choices?.[0]?.delta;
        // 思考模式会先吐 reasoning_content，再吐 content。两者都要往前提，
        // 但前端要能区分 —— 思考过程不该算进回答正文里。
        if (delta?.reasoning_content) emit({ type: 'thinking', text: delta.reasoning_content });
        if (delta?.content) emit({ type: 'delta', text: delta.content });

        if (chunk.usage) {
          promptTokens = chunk.usage.prompt_tokens ?? 0;
          completionTokens = chunk.usage.completion_tokens ?? 0;
          cacheHitTokens =
            chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens ?? 0;
        }
      }
    } catch (error) {
      // 客户端主动断开不算故障：用户点了停止，或者关了页面
      if (clientSignal.aborted) {
        status = 'aborted';
      } else {
        status = 'error';
        failure = error instanceof Error ? error.message : String(error);
        // 不在这里立刻 throw：失败的调用同样花了钱（预填充已经算过），
        // 要先落一条 ai_runs 再抛，否则出故障时账目上完全看不到痕迹。
        upstreamError =
          error instanceof AppError ? error : new AppError('AI_UPSTREAM_FAILED', `调用模型失败：${failure}`);
        this.logger.warn(`调用上游失败：${failure}`);
      }
    } finally {
      clearTimeout(timer);
      clientSignal.removeEventListener('abort', abortFromClient);
    }

    const latencyMs = Date.now() - started;
    const costMicros = estimateCostMicros({ model, promptTokens, completionTokens, cacheHitTokens });

    // 记账失败不能影响用户已经看到的回答：钱是花出去了，但不该因此报错。
    let runId: string | null = null;
    try {
      const run = await this.prisma.withTenant(orgId, (tx) =>
        tx.aiRun.create({
          data: {
            orgId,
            // 数据库对 kind 有 check 约束：classify / suggest / embed / ask。
            // 对话属于 ask。
            kind: 'ask',
            model,
            // 同理 status 只允许 success / failed / timeout。
            // 「用户主动停止」在库里记成 failed，靠 error 文案区分 ——
            // 不为这一种情况去改约束，代价大于收益。
            status: status === 'success' ? 'success' : 'failed',
            promptTokens,
            completionTokens,
            costMicros,
            latencyMs,
            error: failure ? failure.slice(0, 500) : status === 'aborted' ? '客户端中断' : null,
          },
          select: { id: true },
        }),
      );
      runId = run.id;
    } catch (error) {
      this.logger.warn(`写 ai_runs 失败：${error instanceof Error ? error.message : String(error)}`);
    }

    // 客户端已经走了，没人接这个 done 帧
    if (clientSignal.aborted) return;
    if (upstreamError) throw upstreamError;

    emit({
      type: 'done',
      runId,
      model,
      promptTokens,
      completionTokens,
      cacheHitTokens,
      costMicros,
      latencyMs,
    });
  }
}

/**
 * 从上游字节流里按行解析 SSE，只把 data 段吐出来。
 *
 * 三个容易写错的地方：
 *   1. 分块边界不保证落在行尾。一个 JSON 被切成两个 TCP 包是常态，
 *      必须保留半行（carry），不能每块都当完整行解析。
 *   2. SSE 用空行分隔事件，但 OpenAI 兼容实现一律是「一行 data 一个事件」，
 *      这里按行处理即可（注释行以 `:` 开头，直接丢）。
 *   3. TextDecoder 要 streaming 模式，否则一个汉字被切断会解出乱码。
 */
async function* readSseData(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let carry = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      carry += decoder.decode(value, { stream: true });

      const lines = carry.split('\n');
      // 最后一段可能是半行，留到下一轮
      carry = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) continue;
        if (!trimmed.startsWith('data:')) continue;
        yield trimmed.slice(5).trim();
      }
    }

    // 流结束时残留的最后一行（正常不会触发，兜底）
    const tail = (carry + decoder.decode()).trim();
    if (tail.startsWith('data:')) yield tail.slice(5).trim();
  } finally {
    reader.releaseLock();
  }
}

/** 上游错误体可能是 JSON 也可能是 HTML，取一段可读的文本就行 */
function summarize(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed.error?.message) return parsed.error.message.slice(0, 200);
  } catch {
    /* 不是 JSON，走下面的截断 */
  }
  return raw.replace(/\s+/g, ' ').slice(0, 200);
}
