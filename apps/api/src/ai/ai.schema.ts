import { z } from 'zod';

import { PRICED_MODELS } from './pricing';

/**
 * 单条消息。role 只有三种，OpenAI 兼容协议里 tool 是第四种 ——
 * 但那是**服务端内部**往上游回填工具结果时用的角色，客户端不该传。
 * 原因：tool 消息必须对应一个服务端自己收到的 tool_call_id，
 * 前端伪造的 id 只会让上游 400。所以这里保持三种，tool 由 agent 自己拼。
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

/**
 * agent 的入参在对话基础上多一个 maxRounds。
 * 上限给到 8：再多就不像「查资料」，更像模型迷路了，这时候该停的是它而不是等它。
 */
export const agentRequestSchema = chatRequestSchema
  .extend({ maxRounds: z.number().int().min(1).max(8).optional() })
  .strict();

export type AgentRequest = z.infer<typeof agentRequestSchema>;

/** 服务端通过 SSE 推给前端的帧，用一个 type 字段区分 */
export type ChatEvent =
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  /** 模型决定调用某个工具（参数已解析好，解析失败时不会发这一帧） */
  | { type: 'tool_call'; round: number; id: string; name: string; args: unknown }
  /** 工具执行完毕。ok=false 时 preview 里是错误原因 */
  | {
      type: 'tool_result';
      round: number;
      id: string;
      name: string;
      ok: boolean;
      ms: number;
      preview: string;
    }
  | {
      type: 'done';
      runId: string | null;
      model: string;
      promptTokens: number;
      completionTokens: number;
      cacheHitTokens: number;
      costMicros: number;
      latencyMs: number;
      /** 只有 agent 模式有：一共跑了几轮模型调用 */
      rounds?: number;
    }
  | { type: 'error'; code: string; message: string };
