import { streamRequest } from './client'

export type ChatRole = 'system' | 'user' | 'assistant'

export interface ChatMessage {
  role: ChatRole
  content: string
}

/** 服务端 SSE 推来的帧，和后端 ai.schema.ts 的 ChatEvent 一一对应 */
export type ChatFrame =
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  /** agent 模式：模型决定调用工具（args 已由服务端解析成对象） */
  | { type: 'tool_call'; round: number; id: string; name: string; args: unknown }
  /** agent 模式：工具执行完毕 */
  | {
      type: 'tool_result'
      round: number
      id: string
      name: string
      ok: boolean
      ms: number
      preview: string
    }
  | {
      type: 'done'
      runId: string | null
      model: string
      promptTokens: number
      completionTokens: number
      cacheHitTokens: number
      costMicros: number
      latencyMs: number
      /** 只有 agent 模式有 */
      rounds?: number
    }
  | { type: 'error'; code: string; message: string };

export interface ChatOptions {
  model?: string
  temperature?: number
  maxTokens?: number
  /** agent 专用：最多几轮工具调用 */
  maxRounds?: number
}

/**
 * 发起一次流式请求，把服务端推来的帧逐个 yield 出去。
 *
 * 用 fetch + ReadableStream 而不是 EventSource：EventSource 只能发 GET，
 * 不能带 Authorization 头，也没法传 messages 数组 —— 三个限制它全中。
 *
 * 分帧逻辑和后端服务端那边的解析是一样的：TCP 分块不保证落在帧边界上，
 * 半帧要留到下一块，否则 JSON.parse 会随网络状况随机失败。
 */
async function* streamFrames(
  path: string,
  body: unknown,
  signal?: AbortSignal,
): AsyncGenerator<ChatFrame> {
  const res = await streamRequest(path, body, signal)
  if (!res.body) throw new Error('响应没有可读的流')

  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let carry = ''

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      carry += decoder.decode(value, { stream: true })

      // SSE 用空行分隔帧
      const frames = carry.split('\n\n')
      carry = frames.pop() ?? ''

      for (const frame of frames) {
        const line = frame.split('\n').find((item) => item.startsWith('data:'))
        if (!line) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        yield JSON.parse(payload) as ChatFrame
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** 纯对话：一轮请求一轮回答，不碰工具 */
export function streamChat(
  orgId: string,
  messages: ChatMessage[],
  options: ChatOptions = {},
  signal?: AbortSignal,
): AsyncGenerator<ChatFrame> {
  const { maxRounds: _ignored, ...rest } = options
  return streamFrames(`/orgs/${orgId}/ai/chat`, { messages, ...rest }, signal)
}

/** agent：服务端会自己循环「调模型 → 执行工具」，前端只负责按帧渲染 */
export function streamAgent(
  orgId: string,
  messages: ChatMessage[],
  options: ChatOptions = {},
  signal?: AbortSignal,
): AsyncGenerator<ChatFrame> {
  return streamFrames(`/orgs/${orgId}/ai/agent`, { messages, ...options }, signal)
}
