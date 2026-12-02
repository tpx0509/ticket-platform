import { http } from './client'

/** 检索命中的一段，字段与后端 rag.service.ts 的 SearchHit 一一对应 */
export interface KbHit {
  chunkId: string
  articleId: string
  title: string
  sourcePath: string | null
  seq: number
  content: string
  score: number
}

export interface KbSearchResult {
  question: string
  model: string
  hits: KbHit[]
  tokens: number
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
