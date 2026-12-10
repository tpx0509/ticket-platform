import { z } from 'zod';

/**
 * 环境变量是整个进程唯一的外部输入。这里校验失败就直接退出启动，
 * 而不是等运行到某个请求时才暴露 undefined。
 */

const emptyToUndefined = (value: unknown): unknown =>
  value === '' || value === null ? undefined : value;

const intFromEnv = (fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).max(max).default(fallback));

const boolFromEnv = (fallback: boolean) =>
  z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    return value === 'true' || value === '1';
  }, z.boolean());

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: intFromEnv(4000, 1, 65535),

    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\/\S+$/, '必须是 postgresql:// 连接串'),
    // 迁移用的 owner 连接串，只有 CLI 和运维脚本需要，应用进程可以不配。
    DATABASE_URL_MIGRATE: z
      .preprocess(emptyToUndefined, z.string().regex(/^postgres(ql)?:\/\/\S+$/, '必须是 postgresql:// 连接串').optional()),
    DATABASE_POOL_MAX: intFromEnv(10, 1, 100),

    REDIS_URL: z.string().regex(/^rediss?:\/\/\S+$/, '必须是 redis:// 连接串'),

    JWT_ACCESS_SECRET: z.string().min(32, '至少 32 字符，短密钥可被暴力破解'),
    JWT_REFRESH_SECRET: z.string().min(32, '至少 32 字符，短密钥可被暴力破解'),
    JWT_ACCESS_TTL: intFromEnv(900, 60),
    JWT_REFRESH_TTL: intFromEnv(604_800, 600),
    COOKIE_DOMAIN: z.string().default('localhost'),
    COOKIE_SECURE: boolFromEnv(false),

    // 允许跨域的前端地址，逗号分隔。带凭证的跨域请求不能用 '*' 通配，
    // 必须逐个列出来。默认值只覆盖本地开发，线上要显式写成真实域名。
    CORS_ORIGINS: z
      .preprocess(emptyToUndefined, z.string().default('http://localhost:5173,http://127.0.0.1:5173')),

    LLM_BASE_URL: z.string().regex(/^https?:\/\/\S+$/, '必须是 http(s) 地址'),
    LLM_API_KEY: z.string().optional(),
    // 模型名要和 ai/pricing.ts 的价目表对得上，否则算出的费用会是 0
    LLM_CHAT_MODEL: z.string().default('deepseek-flash'),
    LLM_FAST_MODEL: z.string().default('deepseek-flash'),
    LLM_TIMEOUT_MS: intFromEnv(60_000, 1_000),

    // ---------------------------------------------------------------- embedding
    // 为什么单独一套配置而不复用 LLM_*：DeepSeek 只做对话，没有 /embeddings 接口。
    // 硬要共用一个 base_url 的话，换对话模型就会顺手把向量模型打断，
    // 而两者绑定的东西完全不同 —— 对话模型可以随时换，embedding 模型一换，
    // 库里已有的向量全部作废（不同模型的向量空间不可比），必须整库重灌。
    //
    // 默认接阿里云百炼（DashScope）的 OpenAI 兼容模式：
    // 国内直连、按量计费、text-embedding-v4 支持指定 1024 维。
    EMBED_BASE_URL: z.string().regex(/^https?:\/\/\S+$/, '必须是 http(s) 地址')
      .default('https://dashscope.aliyuncs.com/compatible-mode/v1'),
    EMBED_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    EMBED_MODEL: z.string().default('text-embedding-v4'),
    // 必须和 kb_chunks.embedding 的列宽 vector(1024) 一致。
    // 不一致时检索不会报错，只会「查什么都差不多」—— 所以 embedding 客户端
    // 会逐条校验返回维度，对不上直接抛错，宁可灌库失败也不要灌进一库垃圾。
    EMBED_DIM: intFromEnv(1024, 64, 4096),
    // DashScope 单次最多 10 条文本，超出直接 400。可调是为了换别家时不用改代码。
    EMBED_BATCH_SIZE: intFromEnv(10, 1, 128),
    // 灌库用：一篇文档几十批，单批慢一点不影响体感，给足 30s 免得白白重试。
    EMBED_TIMEOUT_MS: intFromEnv(30_000, 1_000),
    // 检索用：用户在页面上等结果，一条问句只发一次请求。上游偶发卡住时
    // 30s 太久了 —— 实测有过「吃满 30s 超时再重试 1.4s 成功」、用户感知 31s 的情况。
    // 检索侧单独压到 6s，最多重试 1 次，最坏 ~12s 也能给用户一个明确结果。
    EMBED_QUERY_TIMEOUT_MS: intFromEnv(6_000, 1_000),

    // ------------------------------------------------------------------ rerank
    // 精排（交叉编码器）：把 query 和候选段落拼一起重新打分。
    // 和 embedding 一样走百炼，但接口是**原生协议**而不是 OpenAI 兼容协议，
    // base 到 /api/v1 为止，路径里还有 /services/rerank/text-rerank/text-rerank。
    RERANK_BASE_URL: z.string().regex(/^https?:\/\/\S+$/, '必须是 http(s) 地址')
      .default('https://dashscope.aliyuncs.com/api/v1'),
    // 留空则复用 EMBED_API_KEY：同一个百炼账号一个 key 就够
    RERANK_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
    RERANK_MODEL: z.string().default('qwen3.7-text-rerank'),
    // 总开关。关掉 = 纯向量检索，用于对比效果和临时省钱
    RERANK_ENABLED: boolFromEnv(true),
    // 从库里捞出多少条候选送去精排。20 是经验值：
    // 少了漏召回（向量排 20 名开外的，rerank 也难救回来），
    // 多了线性涨钱涨时间（每 10 条约 60ms、¥0.005）
    RERANK_CANDIDATES: intFromEnv(20, 2, 100),
    // 精排是用户等着的路径，最多给 5s；超时即降级回向量排序，不重试
    RERANK_TIMEOUT_MS: intFromEnv(5_000, 500),
    // 精排分数的门槛。和余弦不是同一个尺度，不能直接套 0.4。
    // 实测（qwen3.7-text-rerank，20 道正样本 + 3 道负样本）：
    //   正样本 top1 落在 0.742–1.000，负样本最高只到 0.429，空档很明显。
    // 0.5 取在空档中间偏下：既挡住无关问句，又不至于压到正常的弱相关命中。
    RERANK_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.5),

    STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_DIR: z.string().default('.data/uploads'),
    UPLOAD_MAX_BYTES: intFromEnv(10 * 1024 * 1024, 1),

    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    // 可选：配了就同时写一份到这个文件，不配则只写 stdout。
    // 容器里由 compose 注入 /app/logs/app.log，宿主机 logrotate 切的就是它。
    LOG_FILE: z.preprocess(emptyToUndefined, z.string().optional()),
    SENTRY_DSN: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== 'production') return;
    for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const) {
      if (value[key].startsWith('dev_only')) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: '生产环境不允许使用开发期密钥',
        });
      }
    }
  });

export type AppConfig = z.infer<typeof envSchema>;
