import { z } from 'zod';

import { PRICED_MODELS } from './pricing';

/**
 * 单条消息。role 只有三种，OpenAI 兼容协议里 tool 是第四种，
 * 那是 D21 的事，现在先不开 —— 提前开了等于让模型返回 tool_call 而我们没有执行器。
 */
export const chatMessageSchema = z
  .object({
    role: z.enum(['system', 'user', 'assistant']),
    // 上限是兜底：一条消息塞十万字，光上传就够呛，还会把上下文顶爆
    content: z.string().min(1, '消息不能为空').max(8_000, '单条消息超过 8000 字'),
  })
  .strict();

export const chatRequestSchema = z
  .object({
    // 24 条 × 8000 字 ≈ 19 万字符，远小于 1M 上下文，但足够挡住误用。
    // 真正的上下文长度控制要靠前端只回传最近 N 轮，不能指望这里。
    messages: z.array(chatMessageSchema).min(1, '至少一条消息').max(24, '一次最多 24 条消息'),
    model: z.enum(PRICED_MODELS).optional(),
    /** 越高越发散。0–2 是 OpenAI 协议的范围，部分模型实际只认 0–1 */
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(1).max(4_096).optional(),
  })
  .strict();

export type ChatMessage = z.infer<typeof chatMessageSchema>;
export type ChatRequest = z.infer<typeof chatRequestSchema>;

/** 服务端通过 SSE 推给前端的四种帧，用一个 type 字段区分 */
export type ChatEvent =
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      runId: string | null;
      model: string;
      promptTokens: number;
      completionTokens: number;
      cacheHitTokens: number;
      costMicros: number;
      latencyMs: number;
    }
  | { type: 'error'; code: string; message: string };
