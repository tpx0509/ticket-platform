import { http } from './client'

/** 检索命中的一段，字段与后端 rag.service.ts 的 SearchHit 一一对应 */
export interface KbHit {
  chunkId: string
  articleId: string
  title: string
  sourcePath: string | null
  seq: number
  content: string
  /** 最终排序分数：走了精排就是精排分，降级回向量时是余弦相似度 */
  score: number
  /** 精排时保留下来的余弦相似度，用于排查 */
  vectorScore?: number
}

export interface KbSearchResult {
  question: string
  model: string
  hits: KbHit[]
  /** 本次是否真的过了精排（未配 key 或上游超时会降级为 false） */
  reranked: boolean
  candidates: number
  tokens: number
  rerankTokens: number
  ms: number
}

export interface KbStats {
  articles: number
  chunks: number
  embedded: number
  lastIndexedAt: string | null
}

export function searchKb(orgId: string, question: string, topK: number): Promise<KbSearchResult> {
  return http.send<KbSearchResult>(`/orgs/${orgId}/ai/search`, {
    method: 'POST',
    body: { question, topK },
  })
}

export function getKbStats(orgId: string): Promise<KbStats> {
  return http.send<KbStats>(`/orgs/${orgId}/ai/kb/stats`)
}
