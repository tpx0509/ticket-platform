import { Injectable, Logger } from '@nestjs/common';

import { AppError } from '../common/error-codes';
import { ConfigService } from '../config/config.service';
import { PrismaService } from '../infra/prisma/prisma.service';
import type { ChatEvent, ChatMessage, ChatRequest } from './ai.schema';
import { findTool, toolDefinitionsForModel } from './ai.tools';
import { estimateCostMicros } from './pricing';
// 不能写成 import type：Nest 靠 design:paramtypes 里的构造函数引用做注入，
// 类型导入会在编译后被抹掉，运行时就变成「第 3 个参数是 undefined」。
import { RagService } from './rag.service';
import { readSseData, summarize } from './sse';

/** 上游消息的形状。比 ChatMessage 多两种：带 tool_calls 的 assistant，和 role=tool 的结果 */
type UpstreamMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: UpstreamToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface UpstreamToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface Usage {
  prompt: number;
  completion: number;
  cacheHit: number;
}

interface RoundResult {
  content: string;
  toolCalls: { id: string; name: string; args: string }[];
  usage: Usage;
}

/** 一次请求内最多几轮「调模型 → 执行工具」。超过就停，防死循环 */
const MAX_ROUNDS = 5;
/** 整次 agent 请求的总预算。单轮超时是 LLM_TIMEOUT_MS，这里是所有轮加起来的上限 */
const TOTAL_BUDGET_MS = 90_000;
/** 工具结果回填给模型时的截断长度。模型不需要看完整 JSON，太大只会烧 token */
const TOOL_RESULT_LIMIT = 2_000;

/**
 * 手写的 agent loop。
 *
 * 核心就一句话：**模型不执行工具，它只会说「我要调什么」**。
 * 真正查库的是这里，然后我们把结果按协议塞回 messages 再调一次，
 * 直到模型不再要工具、直接给文字为止。
 *
 * 之所以不用 LangChain 之类：这套东西的全部内容就是下面这个 for 循环
 * 加一个工具注册表，手写八十行，出问题每一行都看得懂。
 */
@Injectable()
export class AiAgentService {
  private readonly logger = new Logger('AI-Agent');

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly rag: RagService,
  ) {}

  async run(
    orgId: string,
    input: ChatRequest & { maxRounds?: number },
    emit: (event: ChatEvent) => void,
    clientSignal: AbortSignal,
  ): Promise<void> {
    const apiKey = this.config.get('LLM_API_KEY');
    if (!apiKey) {
      throw new AppError('AI_NOT_CONFIGURED', '服务端未配置 LLM_API_KEY，AI 功能暂不可用');
    }

    const model = input.model ?? this.config.get('LLM_CHAT_MODEL');
    const url = `${this.config.get('LLM_BASE_URL').replace(/\/+$/, '')}/chat/completions`;
    const maxRounds = input.maxRounds ?? MAX_ROUNDS;
    const started = Date.now();

    const messages: UpstreamMessage[] = input.messages.map((m: ChatMessage) => ({
      role: m.role as 'system' | 'user',
      content: m.content,
    }));

    const totals: Usage = { prompt: 0, completion: 0, cacheHit: 0 };
    let status: 'success' | 'aborted' | 'error' = 'success';
    let failure: string | null = null;
    let rounds = 0;

    /** 已执行过的「工具名+参数」指纹，用来抓模型反复调同一个工具的故障 */
    const executed = new Set<string>();
    let duplicates = 0;

    try {
      for (let round = 1; round <= maxRounds; round++) {
        if (clientSignal.aborted) {
          status = 'aborted';
          break;
        }

        const remaining = TOTAL_BUDGET_MS - (Date.now() - started);
        if (remaining < 2_000) {
          throw new AppError('AI_UPSTREAM_TIMEOUT', '本次对话超过总时长预算，已中止');
        }

        rounds = round;
        // 最后一轮的兜底：如果这轮模型还要工具，说明轮数到顶了，告诉它「别再调了，直接答」
        const isLastRound = round === maxRounds;
        const roundResult = await this.callModel({
          apiKey,
          url,
          model,
          messages,
          signal: clientSignal,
          budgetMs: remaining,
          temperature: input.temperature,
          maxTokens: input.maxTokens,
          emit,
          forceAnswer: isLastRound,
        });

        totals.prompt += roundResult.usage.prompt;
        totals.completion += roundResult.usage.completion;
        totals.cacheHit += roundResult.usage.cacheHit;

        if (roundResult.toolCalls.length === 0) {
          // 没有工具调用 = 模型给出最终答案，loop 结束
          break;
        }

        if (isLastRound) {
          throw new AppError('AI_UPSTREAM_FAILED', `模型在 ${maxRounds} 轮内没有给出最终回答`);
        }

        // 1. 把模型这一轮的话（可能带一段开场白）连同 tool_calls 原样回填。
        //    这一步不能省：上游要求 tool 结果必须对应一个它自己发过的 tool_call_id，
        //    少了这条 assistant 消息，下一轮会直接 400。
        messages.push({
          role: 'assistant',
          content: roundResult.content || null,
          tool_calls: roundResult.toolCalls.map((call) => ({
            id: call.id,
            type: 'function' as const,
            function: { name: call.name, arguments: call.args },
          })),
        });

        // 2. 并发执行。一条 assistant 消息里可能带多个 tool_call（「比较上周和本周」就是两个），
        //    串行执行纯属浪费；回填顺序无所谓，但 tool_call_id 必须一一对上。
        const results = await Promise.all(
          roundResult.toolCalls.map((call) =>
            this.executeTool(orgId, call, round, emit, executed, () => {
              duplicates += 1;
            }),
          ),
        );

        // 3. 结果按 tool 角色回填，然后进下一轮
        for (const result of results) {
          messages.push({
            role: 'tool',
            tool_call_id: result.id,
            content: result.content,
          });
        }

        if (duplicates >= 2) {
          // 同参数重复调用两次以上，通常是模型陷入了循环，继续跑只会烧钱
          throw new AppError('AI_UPSTREAM_FAILED', '模型反复调用同一个工具，已中止');
        }
      }
    } catch (error) {
      if (clientSignal.aborted) {
        status = 'aborted';
      } else {
        status = 'error';
        failure = error instanceof Error ? error.message : String(error);
        this.logger.warn(`agent 执行失败：${failure}`);

        // 失败也要记账：预填充的 token 已经花掉了
        await this.saveRun(orgId, { model, status, totals, started, rounds, failure });

        if (clientSignal.aborted) return;
        throw error instanceof AppError
          ? error
          : new AppError('AI_UPSTREAM_FAILED', `agent 执行失败：${failure}`);
      }
    }

    const latencyMs = Date.now() - started;
    const costMicros = estimateCostMicros({
      model,
      promptTokens: totals.prompt,
      completionTokens: totals.completion,
      cacheHitTokens: totals.cacheHit,
    });

    const runId = await this.saveRun(orgId, {
      model,
      status,
      totals,
      started,
      rounds,
      failure: status === 'aborted' ? '客户端中断' : failure,
    });

    if (clientSignal.aborted) return;

    emit({
      type: 'done',
      runId,
      model,
      promptTokens: totals.prompt,
      completionTokens: totals.completion,
      cacheHitTokens: totals.cacheHit,
      costMicros,
      latencyMs,
      rounds,
    });
  }

  /**
   * 调一轮模型。流式收，边收边把正文/思考推给前端，
   * 同时把分片的 tool_calls 拼回完整结构。
   */
  private async callModel(options: {
    apiKey: string;
    url: string;
    model: string;
    messages: UpstreamMessage[];
    signal: AbortSignal;
    budgetMs: number;
    temperature?: number;
    maxTokens?: number;
    emit: (event: ChatEvent) => void;
    forceAnswer: boolean;
  }): Promise<RoundResult> {
    const { apiKey, url, model, messages, signal, budgetMs, emit, forceAnswer } = options;

    // 单轮超时取「配置值」和「剩余总预算」的较小者，避免某一轮吃掉全部时间
    const timeoutMs = Math.min(this.config.get('LLM_TIMEOUT_MS'), budgetMs);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const abortFromClient = (): void => controller.abort();
    if (signal.aborted) abortFromClient();
    else signal.addEventListener('abort', abortFromClient, { once: true });

    let content = '';
    const usage: Usage = { prompt: 0, completion: 0, cacheHit: 0 };
    const partial = new Map<number, { id: string; name: string; args: string }>();

    try {
      const upstream = await this.fetchWithRetry(url, {
        apiKey,
        model,
        messages,
        signal: controller.signal,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        forceAnswer,
      });

      if (!upstream.ok || !upstream.body) {
        const raw = await upstream.text().catch(() => '');
        const detail = summarize(raw);
        throw new AppError(
          'AI_UPSTREAM_FAILED',
          `模型服务返回 ${upstream.status}${detail ? `：${detail}` : ''}`,
        );
      }

      for await (const payload of readSseData(upstream.body)) {
        if (payload === '[DONE]') break;
        let chunk: {
          choices?: {
            delta?: {
              content?: string | null;
              reasoning_content?: string | null;
              tool_calls?: {
                index: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }[];
            };
          }[];
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            prompt_tokens_details?: { cached_tokens?: number };
            prompt_cache_hit_tokens?: number;
          } | null;
        };
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }

        const delta = chunk.choices?.[0]?.delta;
        if (delta?.reasoning_content) emit({ type: 'thinking', text: delta.reasoning_content });
        if (delta?.content) {
          content += delta.content;
          emit({ type: 'delta', text: delta.content });
        }

        // tool_calls 在流里是分片来的：第一片带 id 和 name，后面只带 arguments 的增量。
        // 按 index 归并，不能按出现顺序 —— 并行调用时顺序不保证。
        for (const piece of delta?.tool_calls ?? []) {
          const current = partial.get(piece.index) ?? { id: '', name: '', args: '' };
          if (piece.id) current.id = piece.id;
          if (piece.function?.name) current.name += piece.function.name;
          if (piece.function?.arguments) current.args += piece.function.arguments;
          partial.set(piece.index, current);
        }

        if (chunk.usage) {
          usage.prompt = chunk.usage.prompt_tokens ?? 0;
          usage.completion = chunk.usage.completion_tokens ?? 0;
          usage.cacheHit =
            chunk.usage.prompt_tokens_details?.cached_tokens ??
            chunk.usage.prompt_cache_hit_tokens ??
            0;
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
      if (timedOut) throw new AppError('AI_UPSTREAM_TIMEOUT', `模型响应超时（${timeoutMs}ms）`);
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abortFromClient);
    }

    const toolCalls = [...partial.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => call)
      // 没有 name 或 id 的碎片一律丢掉：上游要求 id 必须能对上，
      // 残缺的调用塞回去只会让下一轮 400
      .filter((call) => call.name && call.id);

    return { content, toolCalls, usage };
  }

  /** 一次 fetch，带 429/5xx/网络抖动的重试。4xx 不重试 —— 重试也不会变对，只多花钱 */
  private async fetchWithRetry(
    url: string,
    body: {
      apiKey: string;
      model: string;
      messages: UpstreamMessage[];
      signal: AbortSignal;
      temperature?: number;
      maxTokens?: number;
      forceAnswer: boolean;
    },
  ): Promise<Response> {
    const delays = [400, 1_200];

    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${body.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify({
            model: body.model,
            messages: body.messages,
            stream: true,
            stream_options: { include_usage: true },
            tools: toolDefinitionsForModel(),
            // auto：模型自己决定要不要调工具。最后一轮强制 none，
            // 相当于告诉它「不许再查了，就用手上的信息回答」，
            // 这是比「达到轮数就报错」更友好的兜底。
            tool_choice: body.forceAnswer ? 'none' : 'auto',
            ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
            ...(body.maxTokens === undefined ? {} : { max_tokens: body.maxTokens }),
          }),
          signal: body.signal,
        });

        const retryable = res.status === 429 || res.status >= 500;
        if (!retryable || attempt >= delays.length) return res;

        const wait = delays[attempt] ?? 1_000;
        this.logger.warn(`上游返回 ${res.status}，${wait}ms 后重试`);
        await sleep(wait);
      } catch (error) {
        if (body.signal.aborted || attempt >= delays.length) throw error;
        const wait = delays[attempt] ?? 1_000;
        this.logger.warn(`上游连接失败，${wait}ms 后重试`);
        await sleep(wait);
      }
    }
  }

  /**
   * 执行单个工具调用，并把「调用 / 结果」两帧推给前端。
   *
   * 这里绝不 throw：工具失败也是一种「结果」，要作为 tool 消息交回给模型，
   * 让它自己决定是换个参数再试、还是如实告诉用户查不到。
   * 直接抛出去会让整个 loop 断掉，用户什么问题都得不到。
   */
  private async executeTool(
    orgId: string,
    call: { id: string; name: string; args: string },
    round: number,
    emit: (event: ChatEvent) => void,
    executed: Set<string>,
    onDuplicate: () => void,
  ): Promise<{ id: string; content: string }> {
    const tool = findTool(call.name);

    let parsed: unknown;
    try {
      parsed = call.args ? JSON.parse(call.args) : {};
    } catch {
      const content = JSON.stringify({ error: '参数不是合法 JSON，请重新生成调用' });
      emit({
        type: 'tool_result',
        round,
        id: call.id,
        name: call.name,
        ok: false,
        ms: 0,
        preview: '参数不是合法 JSON',
      });
      return { id: call.id, content };
    }

    emit({ type: 'tool_call', round, id: call.id, name: call.name, args: parsed });

    const fingerprint = `${call.name}:${stableStringify(parsed)}`;
    if (executed.has(fingerprint)) {
      onDuplicate();
      const content = JSON.stringify({
        error: '这次调用与之前完全相同，结果见上一条 tool 消息，请勿重复调用',
      });
      emit({
        type: 'tool_result',
        round,
        id: call.id,
        name: call.name,
        ok: false,
        ms: 0,
        preview: '重复调用，已跳过',
      });
      return { id: call.id, content };
    }
    executed.add(fingerprint);

    const startedAt = Date.now();
    try {
      if (!tool) throw new Error(`未知工具 ${call.name}`);
      const result = await tool.execute({ orgId, prisma: this.prisma, rag: this.rag }, parsed);
      const ms = Date.now() - startedAt;
      const content = JSON.stringify(result).slice(0, TOOL_RESULT_LIMIT);

      emit({
        type: 'tool_result',
        round,
        id: call.id,
        name: call.name,
        ok: true,
        ms,
        preview: content.slice(0, 300),
      });
      return { id: call.id, content };
    } catch (error) {
      const ms = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`工具 ${call.name} 执行失败：${message}`);

      emit({
        type: 'tool_result',
        round,
        id: call.id,
        name: call.name,
        ok: false,
        ms,
        preview: message.slice(0, 300),
      });
      // 把错误原文交回模型：zod 的报错里带了「哪个字段不合法」，
      // 它据此改参数比我们猜要准
      return { id: call.id, content: JSON.stringify({ error: message.slice(0, 500) }) };
    }
  }

  /** 一次请求只落一条 ai_runs，把各轮 token 加总。按轮记账会让账目碎成一片 */
  private async saveRun(
    orgId: string,
    data: {
      model: string;
      status: 'success' | 'aborted' | 'error';
      totals: Usage;
      started: number;
      rounds: number;
      failure: string | null;
    },
  ): Promise<string | null> {
    const latencyMs = Date.now() - data.started;
    const costMicros = estimateCostMicros({
      model: data.model,
      promptTokens: data.totals.prompt,
      completionTokens: data.totals.completion,
      cacheHitTokens: data.totals.cacheHit,
    });

    try {
      const run = await this.prisma.withTenant(orgId, (tx) =>
        tx.aiRun.create({
          data: {
            orgId,
            kind: 'ask',
            model: data.model,
            status: data.status === 'success' ? 'success' : 'failed',
            promptTokens: data.totals.prompt,
            completionTokens: data.totals.completion,
            costMicros,
            latencyMs,
            error: data.failure ? data.failure.slice(0, 500) : null,
          },
          select: { id: true },
        }),
      );
      return run.id;
    } catch (error) {
      this.logger.warn(`写 ai_runs 失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 键排序后的 JSON，用于生成稳定的调用指纹（{a:1,b:2} 和 {b:2,a:1} 应视为同一次调用） */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}
