import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';

import { API_PREFIX } from './common/api-prefix';
import { requestContextMiddleware } from './common/request-context.middleware';

/**
 * 应用装配。main.ts 和接口测试共用这一份。
 *
 * 为什么必须抽出来：这些中间件和全局前缀写在 main.ts 里，
 * 测试用 Test.createTestingModule 起的应用不会执行 main.ts，
 * 结果就是「线上 401、测试 404」—— 因为测试里的路由没挂 /api/v1 前缀。
 * 两边调同一个函数，才不会各配各的。
 */
export interface AppSetupOptions {
  /**
   * 允许跨域的前端地址。由调用方从环境变量解析后传进来，
   * 不传时用本地开发默认值（接口测试跑的就是这个场景）。
   */
  corsOrigins?: string[];
}

const DEFAULT_CORS_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

export function configureApp(app: INestApplication, options: AppSetupOptions = {}): void {
  /**
   * 反向代理支持。Express 默认把 TCP 直连的地址当作客户端 IP，
   * 部署到 Nginx 后面之后，每个请求都来自 127.0.0.1 —— 后果是
   * rate-limit.guard.ts 把所有用户算成同一个人（共用一个限流桶），
   * 登录日志里记录的 IP 也全是本机，出事时无法追溯。
   *
   * 必须设成数字 1（只信任最近一跳），不能设 true：
   * true 表示信任整条 X-Forwarded-For 链，客户端可以自己伪造这个头、
   * 声称自己是任意 IP，按 IP 限流就形同虚设。
   */
  const express = app.getHttpAdapter().getInstance() as { set?: (key: string, value: unknown) => void };
  express.set?.('trust proxy', 1);

  /**
   * CORS 必须在所有中间件之前生效 —— Nest 内部会把它挂在最前面，
   * 这样浏览器的 OPTIONS 预检能直接被它接住并回 204，
   * 不用走到路由匹配那一步（不配的话预检会 404，请求全被拦）。
   *
   * credentials: true 时 origin 不能用 '*'：浏览器规定带凭证的请求
   * 必须明确知道「是哪一个源被允许」，通配符会被直接拒绝。
   * 所以地址从环境变量 CORS_ORIGINS 读：本地是 5173，线上是真实域名。
   *
   * exposedHeaders 是最容易漏的一步：跨域下 JS 默认只能读 6 个
   * 「简单响应头」，Content-Disposition（下载文件名）、
   * Idempotent-Replay（幂等重放）、Retry-After（限流）都必须显式放出来，
   * 否则代码里 res.headers.get() 拿到的是 null，且不报任何错。
   */
  app.enableCors({
    origin: options.corsOrigins ?? DEFAULT_CORS_ORIGINS,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    // 自定义头会触发预检，不在这个列表里的头会让整个请求失败
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Request-Id'],
    exposedHeaders: ['Content-Disposition', 'Idempotent-Replay', 'Retry-After', 'X-Request-Id'],
    maxAge: 600,
  });

  // cookie-parser 解析 Cookie 头，req.cookies 才能拿到 refresh token。
  // 不签名、不加密，只是把 "a=1; b=2" 拆成对象 —— 内容安全靠 httpOnly + 服务端校验，不靠这个中间件。
  app.use(cookieParser());

  /**
   * 请求体上限。
   *
   * Express 的默认值是 100kb，普通接口够用，但知识库灌库接口一次最多 40 篇
   * Markdown、合计 100 万字符 —— 中文按 UTF-8 三字节算就是 3MB，
   * 默认值会让请求在进 controller 之前就被 413 掉（错误码 COMMON_PAYLOAD_TOO_LARGE，
   * 看起来像「文件太大」，实际是框架限制，很容易误判）。
   *
   * 放到 4mb：够一批文档 + JSON 结构开销，又远小于 nginx 的 client_max_body_size 12m，
   * 不会出现「框架收下了、反代先拒了」这种更难查的错位。真正的内容上限
   * 仍由 zod 校验兜底（单篇 20 万字符、单批 100 万字符），这里只是别让解析层先拦。
   */
  // useBodyParser 是 platform-express 特有的方法（INestApplication 上看不到），
  // 所以先收窄类型。调用必须在 init/listen 之前，configureApp 正好跑在这个位置。
  const parserApp = app as unknown as NestExpressApplication;
  parserApp.useBodyParser('json', { limit: '4mb' });
  parserApp.useBodyParser('urlencoded', { limit: '4mb', extended: true });
  // 必须第一个挂：后面的拦截器和控制器都依赖它写入的 requestId
  app.use(requestContextMiddleware);

  // 所有接口统一挂在 /api/v1，探针和 Swagger 也不例外。
  // 这样 Nginx 侧只需要一条 `location /api/` 反代规则就能覆盖全部后端路由，
  // 不必为 /health 单独开 location —— 少一处配置就少一处和生产环境不一致的可能。
  app.setGlobalPrefix(API_PREFIX);
}
