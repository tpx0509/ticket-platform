import { z } from 'zod';

/**
 * 知识库接口的入参校验。
 *
 * 长度上限都是「防呆」而不是「业务规则」：
 *   - question 500 字已经远超正常提问，再长多半是把整篇文档粘进来了，
 *     那样检索出来的东西不会比直接问一句更准；
 *   - 单篇 20 万字符 ≈ 300KB，够放一份长手册；整批 100 万字符
 *     对应大约 2000 个 chunk，一次 embedding 花几毛钱，超了就该分批灌。
 */
export const searchRequestSchema = z
  .object({
    question: z.string().trim().min(1, '问题不能为空').max(500, '问题超过 500 字'),
    topK: z.number().int().min(1).max(10).optional(),
    // 最终排序分数的门槛；不传则由服务端按「有没有走精排」选默认值
    // （精排用 RERANK_MIN_SCORE，向量用 0.4 —— 两者尺度不同）
    minScore: z.number().min(0).max(1).optional(),
    // 单次请求绕过精排，用于现场对比「加精排前后」的差别；不传跟随 RERANK_ENABLED
    rerank: z.boolean().optional(),
  })
  .strict();

export type SearchRequest = z.infer<typeof searchRequestSchema>;

export const ingestDocumentSchema = z
  .object({
    path: z.string().trim().min(1).max(300),
    title: z.string().trim().min(1).max(200),
    content: z.string().min(1).max(200_000, '单篇文档超过 20 万字符，请拆分后再灌'),
  })
  .strict();

export const ingestRequestSchema = z
  .object({
    documents: z.array(ingestDocumentSchema).min(1).max(40, '一次最多 40 篇'),
    /** 默认 published：只有已发布的文章参与检索，草稿灌进来也查不到 */
    status: z.enum(['draft', 'published']).optional(),
  })
  .strict()
  .refine(
    (value) => value.documents.reduce((sum, doc) => sum + doc.content.length, 0) <= 1_000_000,
    { message: '整批文档合计超过 100 万字符，请分批灌库', path: ['documents'] },
  );

export type IngestRequest = z.infer<typeof ingestRequestSchema>;
