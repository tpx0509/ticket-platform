import { Injectable, Logger } from '@nestjs/common';

import { AppError } from '../common/error-codes';
import { PrismaService } from '../infra/prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { chunkMarkdown, type TextChunk } from './chunking';
import { EmbeddingService, embeddingCostMicros } from './embedding';
import { RerankService, rerankCostMicros } from './rerank';

/**
 * 知识库的写入与检索。
 *
 * 整体是标准 RAG 的离线 / 在线两段：
 *
 *   离线（ingest）：Markdown → 切块 → 批量 embedding → 存 kb_chunks（带 hnsw 索引）
 *   在线（search）：问题 → embedding → `<=>` 余弦距离召回候选 → rerank 精排 → 带出处返回
 *
 * 几处刻意的设计：
 *
 * 1. **embedding 调用绝不放在数据库事务里**。一次灌库要调几十批上游接口，
 *    每批几百毫秒；把网络请求包进事务意味着连接被占用几十秒，还会挡住 vacuum。
 *    这里的顺序是：事务里删旧块、插新块（embedding 先留空）→ 事务外算向量
 *    → 再开事务写回。
 *
 * 2. **失败可重入**。写回向量之前 indexed_at 一保持空，重跑时同一篇文档会被
 *    重新切、重新算，不需要人工清库。已经成功的文档因为内容哈希一致直接跳过，
 *    重跑不会重复花钱。
 *
 * 3. **检索一定带 org_id**。RLS 在数据库层兜底，SQL 里再写一遍不是冗余：
 *    hnsw 索引的过滤发生在扫描之后，明确写出 org_id 能让规划器先缩小范围，
 *    也避免「关掉 RLS 做性能测试」时把别的租户数据检出来。
 *
 * 4. **精排是可选增强，不是必经之路**。没配 key、开了超时、上游 5xx，
 *    一律降级回向量排序并继续返回结果 —— 检索是读路径，缺一条结果比整个查不了更糟。
 */

export type DocStatus = 'draft' | 'published' | 'archived';

/**
 * 默认相关性门槛（余弦相似度），只在**没有精排**时使用。
 *
 * 为什么必须有这个值：向量检索是「取最近的 K 个邻居」，不是「取够像的 K 个」。
 * 库里 273 块，问「鸡蛋炒面」照样能排出一个第一名——只是分数只有 0.2x。
 * 没有门槛，前端就会把 0.2 的垃圾当成命中展示，agent 也会拿它编答案。
 *
 * 0.4 是实测出来的：无关问句落在 0.20–0.34，相关问句在 0.56 以上，
 * 中间有一段明显的空档。取空档中间偏下，宁可多留一点模糊命中。
 *
 * 精排开着的时候用 RERANK_MIN_SCORE —— rerank 的分数尺度完全不同，
 * 套用这个 0.4 会误杀一大片（详细数字见 docs/rag.md 的评估章节）。
 */
export const DEFAULT_MIN_SCORE = 0.4;

export interface IngestDocument {
  /** 稳定标识，一般用仓库相对路径，如 docs/rag.md */
  path: string;
  title: string;
  content: string;
}

export interface IngestOptions {
  /** 不传就用组织里最早加入的 owner，文章表要求 author_id 非空 */
  authorId?: string;
  status?: DocStatus;
}

export interface DocumentResult {
  path: string;
  articleId: string | null;
  chunks: number;
  /** true = 内容没变，跳过了重新切块与向量化 */
  skipped: boolean;
}

export interface IngestSummary {
  documents: DocumentResult[];
  chunks: number;
  tokens: number;
  costMicros: number;
  ms: number;
}

export interface SearchHit {
  chunkId: string;
  articleId: string;
  title: string;
  sourcePath: string | null;
  seq: number;
  content: string;
  /**
   * 最终排序分数。
   * 精排成功时是 rerank 的相关性分（尺度与余弦不同），
   * 降级/关闭精排时是余弦相似度（1 表示完全同向）。
   */
  score: number;
  /** 向量阶段的余弦相似度，精排后保留下来用于排查（没精排时为 undefined） */
  vectorScore?: number;
}

export interface SearchResult {
  question: string;
  model: string;
  hits: SearchHit[];
  /** 这次是否真的过了精排（没 key、超时降级时为 false） */
  reranked: boolean;
  /** 送去精排的候选条数 = 向量召回了多少条，没精排时等于 hits 的召回上限 */
  candidates: number;
  tokens: number;
  /** 精排消耗的 token，没走精排为 0 */
  rerankTokens: number;
  ms: number;
}

export interface KbStats {
  articles: number;
  chunks: number;
  embedded: number;
  lastIndexedAt: Date | null;
}

@Injectable()
export class RagService {
  private readonly logger = new Logger('RAG');

  constructor(
    private readonly prisma: PrismaService,
    private readonly embedding: EmbeddingService,
    private readonly rerank: RerankService,
  ) {}

  /**
   * 灌库。同一 path 重复灌 = 更新，不会产生第二篇。
   */
  async ingest(
    orgId: string,
    documents: IngestDocument[],
    options: IngestOptions = {},
  ): Promise<IngestSummary> {
    if (documents.length === 0) {
      throw new AppError('COMMON_VALIDATION_FAILED', '没有需要灌库的文档');
    }

    const started = Date.now();
    const status = options.status ?? 'published';
    const authorId = options.authorId ?? (await this.resolveAuthorId(orgId));

    const results: DocumentResult[] = [];
    const pending: { id: string; text: string }[] = [];

    for (const doc of documents) {
      const chunks = chunkMarkdown(doc.content);
      if (chunks.length === 0) {
        results.push({ path: doc.path, articleId: null, chunks: 0, skipped: true });
        continue;
      }

      const indexed = await this.indexDocument(orgId, authorId, doc, chunks, status);
      results.push(indexed.summary);
      pending.push(...indexed.pending);
    }

    let tokens = 0;
    if (pending.length > 0) {
      const embedded = await this.embedding.embed(pending.map((item) => item.text));
      tokens = embedded.tokens;

      await this.writeVectors(orgId, pending.map((item, index) => ({
        id: item.id,
        vector: embedded.vectors[index] as number[],
      })));

      // 向量全部落库之后才标 indexed_at：中途失败重跑时，这批文档会重新处理，
      // 而不是被当成「已索引」永久跳过（那才是真正查不出来的脏数据）。
      await this.prisma.withTenant(orgId, (tx) =>
        tx.kbArticle.updateMany({
          where: { orgId, sourcePath: { in: results.filter((item) => item.articleId).map((item) => item.path) } },
          data: { indexedAt: new Date() },
        }),
      );
    }

    const summary: IngestSummary = {
      documents: results,
      chunks: results.reduce((sum, item) => sum + item.chunks, 0),
      tokens,
      costMicros: embeddingCostMicros(tokens),
      ms: Date.now() - started,
    };

    // 全部文档都是「内容没变、跳过」时不记账：
    // 没花钱却写一条 0 token 的 embed 记录，只会让账单里全是噪声。
    if (tokens > 0) {
      await this.recordRun(orgId, {
        kind: 'embed',
        model: this.embedding.model,
        tokens,
        costMicros: summary.costMicros,
        ms: summary.ms,
      }, null);
    }
    this.logger.log(
      `灌库完成 org=${orgId} 文档=${results.length} 块=${summary.chunks} ` +
        `tokens=${tokens} 用时=${summary.ms}ms`,
    );

    return summary;
  }

  /**
   * 语义检索 + 精排。返回的 content 已含标题路径前缀，可直接拼进 prompt。
   *
   * 两段式：向量召回 pool 条候选（只求不漏），再交给 rerank 重排取 topK（求排序准）。
   * options.rerank 传 false 可以单次绕过精排，用于对比效果。
   */
  async search(
    orgId: string,
    question: string,
    topK = 5,
    options: { minScore?: number; rerank?: boolean } = {},
  ): Promise<SearchResult> {
    const started = Date.now();

    // 精排开着就多召回一批候选。pool 取 max(topK, candidates)：
    // topK 比候选数还大时（比如 --top-k 30），只召回 20 条会凭空少给结果。
    const useRerank = (options.rerank ?? true) && this.rerank.configured;
    const pool = useRerank ? Math.max(topK, this.rerank.candidates) : topK;

    // 检索走 embedQuery：短超时（EMBED_QUERY_TIMEOUT_MS）、只重试一次。
    // 灌库的 30s 超时在这里会把「慢一点」放大成「点了没反应」。
    const embedded = await this.embedding.embedQuery(question);
    const vector = toVectorLiteral(embedded.vectors[0] as number[]);

    const rows = await this.prisma.withTenant(orgId, (tx) =>
      tx.$queryRaw<SearchHit[]>(Prisma.sql`
        select
          c.id            as "chunkId",
          c.article_id    as "articleId",
          a.title         as "title",
          a.source_path   as "sourcePath",
          c.seq           as "seq",
          c.content       as "content",
          1 - (c.embedding <=> ${vector}::vector) as "score"
        from kb_chunks c
        join kb_articles a on a.id = c.article_id
        where c.org_id = ${orgId}::uuid
          and a.status = 'published'
          and c.embedding is not null
        order by c.embedding <=> ${vector}::vector
        limit ${pool}
      `),
    );

    // pg 的 float8 经驱动回来可能是字符串（大数保护），统一转成 number 再比较
    const candidates: SearchHit[] = rows.map((row) => ({ ...row, score: Number(row.score) }));

    let ranked = candidates;
    let reranked = false;
    let rerankTokens = 0;

    // 只有一条候选就没必要精排：排序无从谈起，白花一次往返
    if (useRerank && candidates.length > 1) {
      const rerankStarted = Date.now();
      try {
        const result = await this.rerank.rerank(
          question,
          candidates.map((hit) => hit.content),
          { topN: Math.min(topK, candidates.length) },
        );
        rerankTokens = result.tokens;
        reranked = true;
        // 按精排给的下标重排，并把余弦分数留在 vectorScore 里：
        // 排查「为什么这条排第一」时，两个分数都要能看到
        ranked = result.items.map((item) => {
          const hit = candidates[item.index] as SearchHit;
          return { ...hit, score: item.score, vectorScore: hit.score };
        });

        await this.recordRun(orgId, {
          kind: 'rerank',
          model: result.model,
          tokens: result.tokens,
          costMicros: rerankCostMicros(result.tokens),
          ms: Date.now() - rerankStarted,
        }, null);
      } catch (error) {
        // 降级而不是报错：向量排序的结果已经在手里，本来就是能用的。
        // 精排只是「更准一点」，不该因为上游抖动让整个检索失败。
        this.logger.warn(`精排失败，降级为向量排序：${(error as Error).message}`);
        await this.recordRun(orgId, {
          kind: 'rerank',
          model: this.rerank.model,
          tokens: 0,
          costMicros: 0,
          ms: Date.now() - rerankStarted,
        }, (error as Error).message.slice(0, 200));
      }
    }

    // 门槛跟着「实际用的排序方式」走：精排分数的尺度是 RERANK_MIN_SCORE，
    // 降级回向量时必须换回余弦的 0.4，否则会放过一堆 0.2x 的无关段落。
    const threshold = options.minScore ?? (reranked ? this.rerank.minScore : DEFAULT_MIN_SCORE);
    const hits = ranked.filter((hit) => hit.score >= threshold);

    const ms = Date.now() - started;
    // 检索也要记账：每次只有十几到几十 token（约 ¥0.00002），
    // 但「花了多少」这件事必须完整，否则 ai_runs 的总额永远偏低。
    await this.recordRun(orgId, {
      kind: 'embed',
      model: embedded.model,
      tokens: embedded.tokens,
      costMicros: embeddingCostMicros(embedded.tokens),
      ms,
    }, null);

    return {
      question,
      model: embedded.model,
      hits,
      reranked,
      candidates: candidates.length,
      tokens: embedded.tokens,
      rerankTokens,
      ms,
    };
  }

  /** 给前端/运维看的规模指标 */
  async stats(orgId: string): Promise<KbStats> {
    return this.prisma.withTenant(orgId, async (tx) => {
      const [row] = await tx.$queryRaw<
        { articles: bigint; chunks: bigint; embedded: bigint; last: Date | null }[]
      >(Prisma.sql`
        select
          (select count(*) from kb_articles where org_id = ${orgId}::uuid) as "articles",
          (select count(*) from kb_chunks  where org_id = ${orgId}::uuid) as "chunks",
          (select count(*) from kb_chunks  where org_id = ${orgId}::uuid and embedding is not null) as "embedded",
          (select max(indexed_at) from kb_articles where org_id = ${orgId}::uuid) as "last"
      `);

      return {
        articles: Number(row?.articles ?? 0),
        chunks: Number(row?.chunks ?? 0),
        embedded: Number(row?.embedded ?? 0),
        lastIndexedAt: row?.last ?? null,
      };
    });
  }

  // ------------------------------------------------------------------ 内部

  /**
   * 单篇文档入库：内容没变就跳过；变了则删旧块、插新块，向量留待外面统一算。
   */
  private async indexDocument(
    orgId: string,
    authorId: string,
    doc: IngestDocument,
    chunks: TextChunk[],
    status: DocStatus,
  ): Promise<{ summary: DocumentResult; pending: { id: string; text: string }[] }> {
    const existing = await this.prisma.withTenant(orgId, (tx) =>
      tx.kbArticle.findFirst({
        where: { orgId, sourcePath: doc.path },
        select: { id: true, content: true, indexedAt: true, _count: { select: { chunks: true } } },
      }),
    );

    // 内容逐字相同且上次已索引完成 → 整篇跳过，不切块也不算 embedding
    if (existing && existing.content === doc.content && existing.indexedAt) {
      return {
        summary: {
          path: doc.path,
          articleId: existing.id,
          chunks: existing._count.chunks,
          skipped: true,
        },
        pending: [],
      };
    }

    const articleId = await this.prisma.withTenant(orgId, async (tx) => {
      let id: string;
      if (existing) {
        await tx.kbArticle.update({
          where: { id: existing.id },
          data: { title: doc.title, content: doc.content, status, indexedAt: null },
        });
        // 块整批重建：改一个字也可能改变切点，增量对齐的复杂度不值得。
        // 代价是这篇文档的向量要重算，几百块几分钱，换的是不会出现错位的块。
        await tx.kbChunk.deleteMany({ where: { articleId: existing.id } });
        id = existing.id;
      } else {
        const created = await tx.kbArticle.create({
          data: {
            orgId,
            title: doc.title,
            sourcePath: doc.path,
            content: doc.content,
            status,
            authorId,
          },
        });
        id = created.id;
      }

      // embedding 是 Unsupported 类型，Prisma 客户端不认这个字段，
      // 这里只插文本，向量稍后走原生 SQL 更新。
      await tx.kbChunk.createMany({
        data: chunks.map((chunk) => ({
          orgId,
          articleId: id,
          seq: chunk.seq,
          content: chunk.content,
          tokenCount: chunk.tokenCount,
        })),
      });

      return id;
    });

    const rows = await this.prisma.withTenant(orgId, (tx) =>
      tx.kbChunk.findMany({
        where: { articleId },
        select: { id: true, content: true },
        orderBy: { seq: 'asc' },
      }),
    );

    return {
      summary: { path: doc.path, articleId, chunks: rows.length, skipped: false },
      pending: rows.map((row) => ({ id: row.id, text: row.content })),
    };
  }

  /**
   * 批量写回向量。
   *
   * 用一条 `update ... from (values ...)` 而不是逐行 update：
   * 200 块逐行就是 200 次往返，本地几毫秒看不出来，线上跨可用区就变成秒级。
   * 参数一律走占位符，向量只以 `[0.1,0.2,...]` 文本形式传入再 ::vector 转换。
   */
  private async writeVectors(
    orgId: string,
    rows: { id: string; vector: number[] }[],
  ): Promise<void> {
    const CHUNK = 100;
    await this.prisma.withTenant(orgId, async (tx) => {
      for (let start = 0; start < rows.length; start += CHUNK) {
        const slice = rows.slice(start, start + CHUNK);
        const values = Prisma.join(
          slice.map((row) => Prisma.sql`(${row.id}::uuid, ${toVectorLiteral(row.vector)}::text)`),
        );

        await tx.$executeRaw(Prisma.sql`
          update kb_chunks c
          set embedding = v.emb::vector
          from (values ${values}) as v(id, emb)
          where c.id = v.id
        `);
      }
    });
  }

  /**
   * 文章表的 author_id 非空，灌库脚本没有登录用户，只能借组织里最早加入的 owner。
   * 一个组织连 owner 都没有说明数据本身坏了，直接报错比塞一个假 id 强。
   */
  private async resolveAuthorId(orgId: string): Promise<string> {
    return this.prisma.withTenant(orgId, async (tx) => {
      const owner = await tx.membership.findFirst({
        where: { orgId, status: 'active', role: 'owner' },
        select: { userId: true },
        orderBy: { joinedAt: 'asc' },
      });
      // 没有 owner 就退而求其次挂到最早加入的成员上；一个成员都没有才是真坏了
      const fallback =
        owner ??
        (await tx.membership.findFirst({
          where: { orgId, status: 'active' },
          select: { userId: true },
          orderBy: { joinedAt: 'asc' },
        }));

      if (!fallback) {
        throw new AppError('COMMON_NOT_FOUND', `组织 ${orgId} 没有任何可用成员，无法归属知识库文档`);
      }
      return fallback.userId;
    });
  }

  /**
   * 记一条用量。embed / rerank 共用，便于在 ai_runs 里按 kind 汇总花费。
   *
   * model 必须由调用方传：精排和向量是两个模型，写死 embedding 的模型名
   * 会让账单里的 rerank 行看起来是向量调用，排查成本时完全对不上。
   */
  private async recordRun(
    orgId: string,
    run: {
      kind: 'embed' | 'rerank';
      model: string;
      tokens: number;
      costMicros: number;
      ms: number;
    },
    error: string | null,
  ): Promise<void> {
    try {
      await this.prisma.withTenant(orgId, (tx) =>
        tx.aiRun.create({
          data: {
            orgId,
            kind: run.kind,
            model: run.model,
            // 库里的 check 约束只允许 success / failed / timeout，
            // 和对话接口保持一致：失败统一写 failed，原因放 error 字段
            status: error ? 'failed' : 'success',
            promptTokens: run.tokens,
            completionTokens: 0,
            costMicros: run.costMicros,
            latencyMs: run.ms,
            error,
          },
        }),
      );
    } catch (recordError) {
      // 记账失败不能影响主流程：向量已经拿到/文档已经灌进去了，账少一条比请求失败好
      this.logger.warn(`写入 ${run.kind} 用量失败：${(recordError as Error).message}`);
    }
  }
}

/**
 * pgvector 的文本输入格式。
 *
 * 不要用 JSON.stringify 的 `[0.1,0.2]` 直接拼进 SQL —— 一定要走参数占位符，
 * 再在 SQL 里 ::vector。维度错误时数据库会报错；而如果是自己拼字符串，
 * 非法值会变成一条看起来正常、实际是垃圾的向量。
 */
function toVectorLiteral(vector: number[]): string {
  return `[${vector.map((value) => (Number.isFinite(value) ? value : 0)).join(',')}]`;
}
