import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';

/**
 * 请求体上限的回归测试。
 *
 * 起因：知识库灌库接口一次收 40 篇 Markdown，中文按 UTF-8 三字节算能到 3MB，
 * 而 Express 默认上限是 100kb —— 请求在进 controller 之前就被 413 掉，
 * 报出来的是「请求体超出限制」，看上去像业务校验，实际是框架默认值。
 *
 * 这里不打知识库接口（它要登录、要真花钱向量化），只验证解析层：
 * 中等大小的 body 应该畅通，超大 body 仍然被挡住。最后一道内容校验在 zod 里，
 * 解析层只负责别提前把合法请求拒掉。
 */
describe('请求体上限', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bufferLogs: true });
    // 和 main.ts 同一个装配函数，限流、前缀、body 上限都在里面
    configureApp(app);
    await app.init();
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app?.close();
  });

  it('400kb 的请求体不被解析层拦下', async () => {
    const res = await http
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'x'.repeat(400 * 1024) });

    // 业务层会因长度或凭证拒绝（400/401/429 都合理），但不该是 413
    expect(res.status).not.toBe(413);
  });

  it('超过 4mb 仍然返回 413', async () => {
    const res = await http
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'x'.repeat(5 * 1024 * 1024) });

    expect(res.status).toBe(413);
    expect(res.body.error?.code).toBe('COMMON_PAYLOAD_TOO_LARGE');
  });
});
