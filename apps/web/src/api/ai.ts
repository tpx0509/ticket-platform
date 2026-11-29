import { streamRequest } from './client'

export type ChatRole = 'system' | 'user' | 'assistant'

export interface ChatMessage {
  role: ChatRole
  content: string
}

/** 服务端 SSE 推来的四种帧，和后端 ai.schema.ts 的 ChatEvent 一一对应 */
export type ChatFrame =
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  | {
      type: 'done'
      runId: string | null
      model: string
      promptTokens: number
      completionTokens: number
      cacheHitTokens: number
      costMicros: number
      latencyMs: number
    }
  | { type: 'error'; code: string; message: string }

export interface ChatOptions {
  model?: string
  temperature?: number
  maxTokens?: number
}

/**
 * 发起一次流式对话，把服务端推来的帧逐个 yield 出去。
 *
 * 用 fetch + ReadableStream 而不是 EventSource：EventSource 只能发 GET，
 * 不能带 Authorization 头，也没法传 messages 数组 —— 三个限制它全中。
 *
 * 分帧逻辑和后端服务端那边的解析是一样的：TCP 分块不保证落在帧边界上，
 * 半帧要留到下一块，否则 JSON.parse 会随网络状况随机失败。
 */
export async function* streamChat(
  orgId: string,
  messages: ChatMessage[],
  options: ChatOptions = {},
  signal?: AbortSignal,
): AsyncGenerator<ChatFrame> {
  const res = await streamRequest(`/orgs/${orgId}/ai/chat`, { messages, ...options }, signal)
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
