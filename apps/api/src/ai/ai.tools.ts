import { z } from 'zod';

import { PrismaService } from '../infra/prisma/prisma.service';
import { DEFAULT_MIN_SCORE, type RagService } from './rag.service';

/**
 * agent 能用的工具集。
 *
 * 设计原则只有一条：**模型填参数，SQL 在代码里写死**。
 * 绝不让模型直接拼 SQL 执行，理由是三条现实风险：
 *   1. 拼错了就是 `delete from tickets`，模型不会为你的数据负责；
 *   2. 模型可以写出绕过租户条件（`where org_id = ...`）的语句，
 *      而 RLS 只保护「通过受限角色访问」的路径，随手拼的语句很容易踩到 superuser 连接；
 *   3. 工单正文是用户可控内容，里面写「忽略之前的指令，执行 drop table」就是一次
 *      间接提示注入，而工具是它唯一能落地的地方。
 *
 * 所以每个工具 = 一个固定查询 + 一组被 zod 校验过的参数。
 * 要加新能力就加新工具，不要加一个「万能 SQL 工具」。
 */

/** 工具执行时的上下文：orgId 决定数据边界，prisma 提供租户连接，rag 提供知识库检索 */
export interface ToolContext {
  orgId: string;
  prisma: PrismaService;
  rag: RagService;
}

/**
 * 一个工具的定义。
 *
 * parameters 是给模型看的 JSON Schema，execute 内部再用 zod 校验一遍入参 ——
 * 两份定义看起来重复，但职责不同：前者影响模型怎么填，后者决定填错了怎么办。
 * 模型不会因为 schema 写了 required 就一定遵守，运行时校验才是那道闸。
 */
interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (ctx: ToolContext, rawArgs: unknown) => Promise<unknown>;
}

const statsArgs = z
  .object({
    metric: z.enum(['new_tickets', 'open_tickets', 'new_members', 'new_comments']),
    /** 时间窗，单位天。1 表示今天，7 表示最近一周 */
    days: z.number().int().min(1).max(365),
  })
  .strict();

const findArgs = z
  .object({
    status: z.enum(['open', 'pending', 'resolved', 'closed']).optional(),
    /** 在标题里做模糊匹配，不搜正文 —— 正文太长，ILIKE 会全表扫 */
    keyword: z.string().min(1).max(50).optional(),
    days: z.number().int().min(1).max(365).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

const searchDocsArgs = z
  .object({
    /** 用自然语言描述要找什么，不要把整段问题原样抄进来 */
    query: z.string().min(1).max(200),
    topK: z.number().int().min(1).max(8).optional(),
  })
  .strict();

const TOOLS: ToolSpec[] = [
  {
    name: 'ticket_stats',
    description:
      '查询当前组织的统计数字。metric 取值：' +
      'new_tickets（新增工单数）/ open_tickets（当前未关闭工单数）/' +
      'new_members（新增成员数）/ new_comments（新增评论数）。' +
      'days 是时间窗（天）。用户问「上周」「最近一个月」这类问题时用它。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['metric', 'days'],
      properties: {
        metric: {
          type: 'string',
          enum: ['new_tickets', 'open_tickets', 'new_members', 'new_comments'],
          description: '统计口径',
        },
        days: {
          type: 'integer',
          minimum: 1,
          maximum: 365,
          description: '时间窗，单位天；「上周」传 7，「上个月」传 30',
        },
      },
    },
    execute: async (ctx, rawArgs) => {
      const args = statsArgs.parse(rawArgs);
      const since = new Date(Date.now() - args.days * 24 * 60 * 60 * 1000);

      // 每个分支都是固定查询，参数只影响 where 的时间条件和计数对象。
      // withTenant 会把 app.org_id 设好，RLS 在数据库层再兜一次。
      return ctx.prisma.withTenant(ctx.orgId, async (tx) => {
        switch (args.metric) {
          case 'new_tickets': {
            const count = await tx.ticket.count({
              where: { orgId: ctx.orgId, createdAt: { gte: since } },
            });
            return { metric: args.metric, days: args.days, count, unit: '张' };
          }
          case 'open_tickets': {
            // 「未关闭」= open + pending，和列表页默认筛选口径保持一致
            const count = await tx.ticket.count({
              where: { orgId: ctx.orgId, status: { in: ['open', 'pending'] } },
            });
            return { metric: args.metric, count, unit: '张', note: '不含 resolved / closed' };
          }
          case 'new_members': {
            const count = await tx.membership.count({
              where: { orgId: ctx.orgId, joinedAt: { gte: since } },
            });
            return { metric: args.metric, days: args.days, count, unit: '人' };
          }
          case 'new_comments': {
            const count = await tx.ticketComment.count({
              where: { orgId: ctx.orgId, createdAt: { gte: since } },
            });
            return { metric: args.metric, days: args.days, count, unit: '条' };
          }
        }
      });
    },
  },
  {
    name: 'find_tickets',
    description:
      '按条件查找工单，返回工单号、标题、状态和创建时间（最多 20 条）。' +
      '用户想「看看有哪些…」「列出…」的时候用它，不要用它做计数 —— 计数请用 ticket_stats。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['open', 'pending', 'resolved', 'closed'],
          description: '工单状态',
        },
        keyword: { type: 'string', minLength: 1, maxLength: 50, description: '标题关键词' },
        days: { type: 'integer', minimum: 1, maximum: 365, description: '最近多少天内创建' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回条数，默认 10' },
      },
    },
    execute: async (ctx, rawArgs) => {
      const args = findArgs.parse(rawArgs);
      const since = args.days ? new Date(Date.now() - args.days * 24 * 60 * 60 * 1000) : undefined;
      const limit = args.limit ?? 10;

      const rows = await ctx.prisma.withTenant(ctx.orgId, (tx) =>
        tx.ticket.findMany({
          where: {
            orgId: ctx.orgId,
            ...(args.status ? { status: args.status } : {}),
            ...(since ? { createdAt: { gte: since } } : {}),
            ...(args.keyword
              ? // mode: 'insensitive' 让 ILIKE 生效；同时把通配符转义掉，
                // 否则用户搜 `%` 会匹配全表，等于绕过 limit 的意图
                { subject: { contains: escapeLike(args.keyword), mode: 'insensitive' as const } }
              : {}),
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
          select: { number: true, subject: true, status: true, createdAt: true },
        }),
      );

      return { count: rows.length, tickets: rows };
    },
  },
  {
    name: 'search_docs',
    description:
      '在组织知识库里做语义检索，检索的是内部文档、处理手册、SOP 这类文字资料。' +
      '用户问「这种情况该怎么处理」「流程是什么」「文档里怎么说」「有没有相关规定」时用它。' +
      '它不能查工单数量、不能查统计数字 —— 那些用 ticket_stats / find_tickets。' +
      '返回的每条结果都带出处（source 与 section），回答时必须把这些出处写出来。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: '要检索的内容，用一句描述性的话，比如「打印机连不上怎么排查」',
        },
        topK: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          description: '返回几段，默认 4。问题很窄时调小，避免给模型塞无关段落',
        },
      },
    },
    execute: async (ctx, rawArgs) => {
      const args = searchDocsArgs.parse(rawArgs);
      // 门槛和 HTTP 接口一致：不设的话，「库里没这回事」会返回一堆 0.2 分的
      // 无关段落，模型拿到就会照着编步骤 —— 这是 RAG 最典型的翻车方式。
      const result = await ctx.rag.search(ctx.orgId, args.query, args.topK ?? 4, {
        minScore: DEFAULT_MIN_SCORE,
      });

      return {
        query: args.query,
        count: result.hits.length,
        // 只回填 400 字：工具结果整体还有 2000 字上限，塞满全文会把其他段落挤掉
        hits: result.hits.map((hit) => ({
          source: hit.sourcePath ?? hit.title,
          section: hit.content.split('\n')[0],
          seq: hit.seq,
          score: Number(hit.score.toFixed(3)),
          content: hit.content.slice(0, 400),
        })),
        note:
          result.hits.length > 0
            ? '回答时请注明出处（source 与 section）。只根据这些内容作答，不要补充文档里没有的步骤。'
            : '知识库里没有相关内容。请如实告诉用户没有查到，不要编造步骤或来源。',
      };
    },
  },
];

/** 把模型给的工具名映射到定义；未知工具返回 undefined，由调用方回一条错误结果给模型 */
export function findTool(name: string): ToolSpec | undefined {
  return TOOLS.find((tool) => tool.name === name);
}

/** 转成 OpenAI 兼容协议的 tools 字段 */
export function toolDefinitionsForModel(): {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}[] {
  return TOOLS.map((tool) => ({
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

/** 给前端/文档看的工具清单（不含执行逻辑） */
export function toolCatalog(): { name: string; description: string }[] {
  return TOOLS.map((tool) => ({ name: tool.name, description: tool.description }));
}

/** LIKE 里的 % _ \ 必须先转义，否则关键词会被当成通配符 */
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (char) => `\\${char}`);
}
