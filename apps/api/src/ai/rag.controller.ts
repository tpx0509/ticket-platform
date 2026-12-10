import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { OrgMemberGuard } from '../common/org-member.guard';
import { RateLimit } from '../common/rate-limit.decorator';
import { RateLimitGuard } from '../common/rate-limit.guard';
import { Roles } from '../common/roles.decorator';
import { RolesGuard } from '../common/roles.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import {
  RagService,
  type IngestSummary,
  type KbStats,
  type SearchResult,
} from './rag.service';
import {
  type IngestRequest,
  type SearchRequest,
  ingestRequestSchema,
  searchRequestSchema,
} from './rag.schema';

/**
 * 知识库（RAG）。
 *
 * 和对话接口分开两个 controller，是因为它们的「危险程度」不一样：
 * 检索只花一次 embedding（几厘钱），灌库一次能花几毛并且会写数据，
 * 所以角色和限流必须区别对待，混在一个类里很容易给某个方法忘了加守卫。
 *
 * 路由前缀沿用 orgs/:orgId/ai，前端和 nginx 的 SSE 正则、限流维度都不用改。
 */
@ApiTags('ai')
@UseGuards(JwtAuthGuard, OrgMemberGuard, RolesGuard, RateLimitGuard)
@Controller('orgs/:orgId/ai')
export class RagController {
  constructor(private readonly rag: RagService) {}

  @Post('search')
  // 检索是幂等读操作，Nest 的 POST 默认 201 会让人以为「创建了东西」，改回 200
  @HttpCode(200)
  // 所有成员都能查：知识库本来就是给一线看的，卡权限反而逼他们去问别人
  @Roles('owner', 'admin', 'agent', 'viewer')
  // 一次检索 = 一次 embedding，成本可以忽略，但接口仍然要限流：
  // 没有上限的接口迟早会被脚本当成免费搜索用
  @RateLimit({ limit: 30, windowSec: 60 })
  @ApiOperation({
    summary: '知识库语义检索（向量召回 + 精排）',
    description:
      '先用 embedding 在 kb_chunks 里按余弦相似度召回一批候选，再交给 rerank 精排取 topK。' +
      '返回结果带出处；score 默认是精排分，reranked=false 时退化为余弦相似度。' +
      '精排不可用（未配 key / 上游超时）会自动降级为纯向量排序，不返回错误。' +
      '这是 agent 里 search_docs 工具的同一套实现。',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['question'],
      additionalProperties: false,
      properties: {
        question: { type: 'string', maxLength: 500 },
        topK: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
        minScore: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: '最终排序分数的门槛，不传按默认值（精排 0.3 / 向量 0.4）',
        },
        rerank: {
          type: 'boolean',
          description: '传 false 可单次跳过精排，用于对比效果',
        },
      },
    },
  })
  @ApiResponse({ status: 200, description: '命中段落列表（可能为空）' })
  @ApiResponse({ status: 503, description: '服务端未配置 EMBED_API_KEY' })
  async search(
    @Param('orgId', new ZodValidationPipe(z.uuid())) orgId: string,
    @Body(new ZodValidationPipe(searchRequestSchema)) body: SearchRequest,
  ): Promise<SearchResult> {
    const result = await this.rag.search(orgId, body.question, body.topK ?? 5, {
      // 不传就交给 service 选门槛：精排和向量的分数尺度不同，
      // 在这里硬写 0.4 会让加了精排之后「什么都没了」
      minScore: body.minScore,
      rerank: body.rerank,
    });
    // 不自己包 { data }：全局 ResponseInterceptor 会统一加信封
    return result;
  }

  @Get('kb/stats')
  @Roles('owner', 'admin', 'agent', 'viewer')
  @ApiOperation({ summary: '知识库规模：文章数 / 块数 / 已向量化块数 / 最近索引时间' })
  stats(@Param('orgId', new ZodValidationPipe(z.uuid())) orgId: string): Promise<KbStats> {
    return this.rag.stats(orgId);
  }

  @Post('kb/ingest')
  // 灌库是写操作 + 花钱操作，只给管理员。普通成员要更新知识库应该走后台编辑流程。
  @Roles('owner', 'admin')
  // 一次请求最多 40 篇、几毛钱，一分钟两次足够运维重跑；再多就该用脚本串行跑
  @RateLimit({ limit: 2, windowSec: 60 })
  @ApiOperation({
    summary: '灌库：文档切块 + 向量化入库',
    description:
      '按 path 幂等：同一篇文档内容没变会被跳过（不重复花 embedding 费用），' +
      '内容变了则整篇重建块并重新向量化。仓库里的脚本 ' +
      'apps/api/scripts/ingest-docs.ts 调的就是这个服务。',
  })
  async ingest(
    @Param('orgId', new ZodValidationPipe(z.uuid())) orgId: string,
    @Body(new ZodValidationPipe(ingestRequestSchema)) body: IngestRequest,
  ): Promise<IngestSummary> {
    return this.rag.ingest(orgId, body.documents, { status: body.status ?? 'published' });
  }
}
