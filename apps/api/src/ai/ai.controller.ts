import { Body, Controller, Get, Logger, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBody, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { OrgMemberGuard } from '../common/org-member.guard';
import { RateLimit } from '../common/rate-limit.decorator';
import { RateLimitGuard } from '../common/rate-limit.guard';
import { Roles } from '../common/roles.decorator';
import { RolesGuard } from '../common/roles.guard';
import { AppError } from '../common/error-codes';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { AiAgentService } from './ai.agent';
import { AiService } from './ai.service';
import {
  type AgentRequest,
  type ChatEvent,
  type ChatRequest,
  agentRequestSchema,
  chatRequestSchema,
} from './ai.schema';
import { PRICED_MODELS } from './pricing';
import { toolCatalog } from './ai.tools';

/**
 * AI 对话。
 *
 * 响应不是 JSON 而是 SSE（text/event-stream）：模型是一个 token 一个 token 吐的，
 * 等全部生成完再返回，用户要盯着空屏好几秒。流式至少让首字在几百毫秒内出现。
 *
 * 这个接口是**唯一一个不走统一响应信封**的业务接口 —— 信封要求返回一个完整的
 * JSON 对象，而流式响应在协议层就不允许是「先一个对象、后陆续追加」。所以
 * 错误也走 SSE 帧（type: 'error'），只有「还没开始流」的阶段才可能返回 4xx/5xx JSON。
 *
 * 鉴权与限流一个都不能少：这是按 token 付费的接口，被人刷等于直接刷钱。
 */
@ApiTags('ai')
@UseGuards(JwtAuthGuard, OrgMemberGuard, RolesGuard, RateLimitGuard)
@Controller('orgs/:orgId/ai')
export class AiController {
  private readonly logger = new Logger(AiController.name);

  constructor(
    private readonly service: AiService,
    private readonly agentService: AiAgentService,
  ) {}

  @Post('chat')
  @Roles('owner', 'admin', 'agent')
  // 每分钟 10 次。建单才 5 次，这里给 10 是因为对话天然是高频操作；
  // 但绝不能不限 —— 一次 flash 调用四分钱，被循环刷一小时就是几十块。
  @RateLimit({ limit: 10, windowSec: 60 })
  @ApiOperation({
    summary: 'AI 对话（SSE 流式）',
    description:
      '响应 Content-Type 为 text/event-stream，每帧形如 `data: {"type":"delta","text":"..."}`。' +
      '帧类型：thinking（思考过程）/ delta（正文增量）/ done（用量与费用）/ error（流中出错）。',
  })
  @ApiHeader({ name: 'Accept', required: false, description: '建议 text/event-stream' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['messages'],
      additionalProperties: false,
      properties: {
        messages: {
          type: 'array',
          minItems: 1,
          maxItems: 24,
          items: {
            type: 'object',
            required: ['role', 'content'],
            additionalProperties: false,
            properties: {
              role: { type: 'string', enum: ['system', 'user', 'assistant'] },
              content: { type: 'string', maxLength: 8000 },
            },
          },
        },
        model: { type: 'string', enum: PRICED_MODELS },
        temperature: { type: 'number', minimum: 0, maximum: 2 },
        maxTokens: { type: 'integer', minimum: 1, maximum: 4096 },
      },
    },
  })
  @ApiResponse({ status: 200, description: 'SSE 流' })
  @ApiResponse({ status: 429, description: '超出限流：每分钟 10 次' })
  @ApiResponse({ status: 503, description: '服务端未配置 LLM_API_KEY' })
  async chat(
    @Param('orgId', new ZodValidationPipe(z.uuid())) orgId: string,
    @Body(new ZodValidationPipe(chatRequestSchema)) body: ChatRequest,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.pipeSse(req, res, (send, signal) =>
      this.service.streamChat(orgId, body, send, signal),
    );
  }

  @Post('agent')
  @Roles('owner', 'admin', 'agent')
  // 比对话更严：一次 agent 请求最多 5 轮上游调用，成本是普通对话的数倍。
  // 每分钟 5 次，既够人正常用，也不至于被脚本刷穿。
  @RateLimit({ limit: 5, windowSec: 60 })
  @ApiOperation({
    summary: 'AI agent（工具调用，SSE 流式）',
    description:
      '服务端手写 agent loop：模型返回 tool_call → 服务端执行白名单工具 → 结果回填 → 再调模型，' +
      '直到模型给出最终回答。帧类型在对话基础上多两种：tool_call / tool_result；' +
      'done 帧多一个 rounds 字段。可用工具见 GET /orgs/:orgId/ai/tools。',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['messages'],
      additionalProperties: false,
      properties: {
        messages: {
          type: 'array',
          minItems: 1,
          maxItems: 24,
          items: {
            type: 'object',
            required: ['role', 'content'],
            additionalProperties: false,
            properties: {
              role: { type: 'string', enum: ['system', 'user', 'assistant'] },
              content: { type: 'string', maxLength: 8000 },
            },
          },
        },
        model: { type: 'string', enum: PRICED_MODELS },
        temperature: { type: 'number', minimum: 0, maximum: 2 },
        maxTokens: { type: 'integer', minimum: 1, maximum: 4096 },
        maxRounds: { type: 'integer', minimum: 1, maximum: 8, description: '最多几轮工具调用' },
      },
    },
  })
  @ApiResponse({ status: 200, description: 'SSE 流' })
  @ApiResponse({ status: 429, description: '超出限流：每分钟 5 次' })
  async agent(
    @Param('orgId', new ZodValidationPipe(z.uuid())) orgId: string,
    @Body(new ZodValidationPipe(agentRequestSchema)) body: AgentRequest,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.pipeSse(req, res, (send, signal) =>
      this.agentService.run(orgId, body, send, signal),
    );
  }

  @Get('tools')
  @ApiOperation({ summary: '列出 agent 可用的工具（用于前端展示与排查）' })
  tools(): { name: string; description: string }[] {
    // 不自己包 { data } —— ResponseInterceptor 会统一加信封，再包一层就成了 data.data
    return toolCatalog();
  }

  /**
   * SSE 的公共骨架：写头、造 send、把「客户端断开」变成 AbortSignal、统一收尾。
   *
   * 两个接口的差别只在 runner 里，所以这段抽出来 —— 复制一遍的话，
   * 哪天改响应头（比如加 keep-alive 心跳）必然漏改一处。
   */
  private async pipeSse(
    req: Request,
    res: Response,
    run: (send: (event: ChatEvent) => void, signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    // 客户端断开时触发：浏览器关页面、点「停止」、网络断掉都会走到这里。
    // 必须把信号传进 service，让它顺手 abort 上游请求 —— 否则钱继续烧。
    const disconnect = new AbortController();
    res.on('close', () => disconnect.abort());

    // 先把头部写好但**不 flush**：如果连上游都没连上就失败（比如没配 key），
    // 此时 headersSent 还是 false，可以干净地退回一个标准 JSON 错误。
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // 让 Nginx 别攒满缓冲区再发，否则「流式」会变成「一次性蹦出一大段」
    res.setHeader('X-Accel-Buffering', 'no');

    const send = (event: ChatEvent): void => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      await run(send, disconnect.signal);
    } catch (error) {
      const known = error instanceof AppError;
      const status = known ? error.status : 500;
      const code = known ? error.code : 'COMMON_INTERNAL';
      const message = known ? error.message : 'AI 服务暂时不可用';

      if (!res.headersSent) {
        // 流还没开始，可以按正常错误响应返回，前端按 JSON 解析
        res.status(status);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({ error: { code, message, requestId: req.requestId ?? 'unknown' } }),
        );
        return;
      }

      // 已经开始推流了，HTTP 状态码改不了，只能把错误塞进流里让前端自己判断
      this.logger.warn(`流中出错 ${code}: ${message}`);
      send({ type: 'error', code, message });
    } finally {
      if (!res.writableEnded) res.end();
    }
  }
}
