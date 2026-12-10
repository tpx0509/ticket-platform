import 'reflect-metadata';

import fs from 'node:fs';
import path from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';

import { chunkMarkdown } from '../src/ai/chunking';
import { EmbeddingService } from '../src/ai/embedding';
import { RerankService } from '../src/ai/rerank';
import { RagService, type IngestDocument } from '../src/ai/rag.service';
import { ConfigService } from '../src/config/config.service';
import { loadEnv } from '../src/config/load-env';
import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaService } from '../src/infra/prisma/prisma.service';

/**
 * 把仓库里的 Markdown 灌进知识库。
 *
 *   pnpm kb:ingest -- --org yunqi                 # 灌 docs/ 下全部
 *   pnpm kb:ingest -- --org yunqi --dry-run       # 只切块、不花钱
 *   pnpm kb:ingest -- --org yunqi --only ai-chat  # 只灌名字含 ai-chat 的文件
 *   pnpm kb:ingest -- --org yunqi --remote https://api.xin2win.top
 *                                                 # 灌线上：走 HTTP，不连数据库
 *
 * 为什么用 tsx 脚本而不是纯 REST：灌库是运维动作，要能进 CI、能 SSH 上去执行，
 * 而且脚本能直接复用 Nest 容器里的 RagService —— 走 HTTP 的话还得先有个 token。
 * 复用的是同一份切块与 embedding 逻辑，不是另写一遍。
 *
 * 但线上跑不了这个脚本：生产镜像是 `pnpm deploy --prod`，既没有 tsx 也没有
 * scripts/ 目录。所以给了 `--remote`：本机读文件、按 HTTP 调 /ai/kb/ingest，
 * 切块与向量化在服务端做。token 用 --token 传，或读环境变量 KB_TOKEN。
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO_ROOT = path.resolve(__dirname, '../../..');

interface Args {
  org: string;
  dir: string;
  status: 'draft' | 'published';
  dryRun: boolean;
  only: string | null;
  reset: boolean;
  /** 有值就走 HTTP，值是 API 根地址，如 https://api.xin2win.top */
  remote: string | null;
  token: string | null;
}

/** 取 `--name value` 形式的参数值 */
function getArg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function parseArgs(argv: string[]): Args {
  const org = getArg(argv, 'org');
  if (!org) {
    throw new Error('缺少 --org（组织 slug 或 uuid），例如 --org yunqi');
  }

  return {
    org,
    dir: path.resolve(REPO_ROOT, getArg(argv, 'dir') ?? 'docs'),
    status: getArg(argv, 'status') === 'draft' ? 'draft' : 'published',
    dryRun: argv.includes('--dry-run'),
    only: getArg(argv, 'only') ?? null,
    reset: argv.includes('--reset'),
    remote: getArg(argv, 'remote') ?? null,
    token: getArg(argv, 'token') ?? process.env.KB_TOKEN ?? null,
  };
}

/** 递归收集 Markdown；深度限制在 3 层，避免误把 node_modules 扫进来 */
function collectMarkdown(dir: string, depth = 0): string[] {
  if (depth > 3 || !fs.existsSync(dir)) return [];
  const files: string[] = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectMarkdown(full, depth + 1));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full);
  }
  return files;
}

function titleOf(file: string, content: string): string {
  const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
  return heading ?? path.basename(file, '.md');
}

/**
 * 线上灌库：本机读文件，按 HTTP 调 `POST /ai/kb/ingest`。
 *
 * 切块和向量化都在服务端做，所以本机只需要 EMBED 之外的登录凭据。
 * token 用管理员的 access token（15 分钟有效，够跑完一批；过期就重新登录拿一个）。
 */
async function pushRemote(args: Args, documents: IngestDocument[]): Promise<void> {
  if (!args.token) {
    throw new Error('--remote 需要登录 token：传 --token <jwt>，或先 export KB_TOKEN=<jwt>');
  }
  if (args.reset) {
    // 服务端没有「清空知识库」接口，这是故意的：删数据不该能一条 HTTP 就完成
    throw new Error('--remote 不支持 --reset；要清库请在服务器上用 --reset 跑本地脚本，或手工删 kb_articles');
  }

  const api = `${(args.remote as string).replace(/\/+$/, '')}/api/v1`;
  const headers = {
    Authorization: `Bearer ${args.token}`,
    'Content-Type': 'application/json',
  };

  // 路由里要的是 orgId（uuid），这里把 slug 换掉；顺便验证 token 还没过期
  const orgsRes = await fetch(`${api}/orgs`, { headers });
  if (!orgsRes.ok) {
    throw new Error(`拉取组织列表失败：HTTP ${orgsRes.status} ${(await orgsRes.text()).slice(0, 200)}`);
  }
  const orgs = ((await orgsRes.json()) as { data?: { id: string; slug: string; name: string }[] })
    .data ?? [];
  const org = orgs.find((item) => item.id === args.org || item.slug === args.org);
  if (!org) {
    throw new Error(
      `当前账号不属于组织 ${args.org}（可用：${orgs.map((item) => item.slug).join(', ') || '无'}）`,
    );
  }

  // 服务端单批上限 40 篇 / 100 万字符，这里按同样的边界切，避免整批被 400
  const batches = splitBatches(documents);
  console.log(
    `线上灌库：${api} org=${org.name}(${org.id}) ` +
      `文档=${documents.length} 分 ${batches.length} 批\n`,
  );

  let chunks = 0;
  let tokens = 0;
  let costMicros = 0;

  for (const [index, batch] of batches.entries()) {
    const res = await fetch(`${api}/orgs/${org.id}/ai/kb/ingest`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ documents: batch, status: args.status }),
    });
    if (!res.ok) {
      throw new Error(`第 ${index + 1} 批失败：HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    }

    const { data } = (await res.json()) as {
      data: {
        chunks: number;
        tokens: number;
        costMicros: number;
        documents: { path: string; chunks: number; skipped: boolean }[];
      };
    };

    for (const doc of data.documents) {
      console.log(`  ${doc.path.padEnd(40)} ${doc.skipped ? '跳过（内容未变）' : `${doc.chunks} 块`}`);
    }
    chunks += data.chunks;
    tokens += data.tokens;
    costMicros += data.costMicros;
  }

  console.log(`\n完成：${chunks} 块，${tokens} tokens，约 ¥${(costMicros / 1_000_000).toFixed(6)}`);
}

/** 按服务端的两个上限切批：一次最多 40 篇、合计不超过 100 万字符 */
function splitBatches(
  documents: IngestDocument[],
  maxDocs = 40,
  maxChars = 1_000_000,
): IngestDocument[][] {
  const batches: IngestDocument[][] = [];
  let current: IngestDocument[] = [];
  let chars = 0;

  for (const doc of documents) {
    if (current.length >= maxDocs || chars + doc.content.length > maxChars) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(doc);
    chars += doc.content.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * slug → uuid。
 *
 * 应用连接用的是受限角色，organizations 表上 RLS 是 FORCE 的，
 * 没有 app.org_id / app.user_id 就一行都看不到 —— 而这里恰恰还不知道 org_id。
 * 所以借迁移用的 owner 连接串查这一次，查完立刻断开，不参与后续写入。
 */
async function resolveOrgId(slugOrId: string): Promise<string> {
  if (UUID_RE.test(slugOrId)) return slugOrId;

  const url = process.env.DATABASE_URL_MIGRATE?.trim() || process.env.DATABASE_URL;
  if (!url) throw new Error('缺少 DATABASE_URL_MIGRATE / DATABASE_URL');

  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    const rows = await client.$queryRaw<{ id: string }[]>`
      select id from organizations where slug = ${slugOrId} limit 1
    `;
    if (!rows[0]) throw new Error(`找不到 slug 为 ${slugOrId} 的组织`);
    return rows[0].id;
  } finally {
    await client.$disconnect();
  }
}

async function main(): Promise<void> {
  loadEnv();
  const args = parseArgs(process.argv.slice(2));

  const files = collectMarkdown(args.dir).filter(
    (file) => !args.only || file.includes(args.only),
  );
  if (files.length === 0) {
    throw new Error(`${args.dir} 下没有找到 Markdown 文件`);
  }

  const documents = files.map((file) => {
    const content = fs.readFileSync(file, 'utf8');
    return {
      path: path.relative(REPO_ROOT, file).split(path.sep).join('/'),
      title: titleOf(file, content),
      content,
    };
  });

  // 干跑：只验证切块，不打任何网络请求，不花一分钱
  if (args.dryRun) {
    let totalChunks = 0;
    let totalTokens = 0;
    for (const doc of documents) {
      const chunks = chunkMarkdown(doc.content);
      const tokens = chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);
      totalChunks += chunks.length;
      totalTokens += tokens;
      console.log(
        `${doc.path.padEnd(34)} ${String(doc.content.length).padStart(7)} 字  ` +
          `${String(chunks.length).padStart(3)} 块  ~${tokens} tokens`,
      );
    }
    console.log(
      `\n合计 ${documents.length} 篇 / ${totalChunks} 块 / ~${totalTokens} tokens` +
        `（embedding 约 ¥${((totalTokens * 0.5) / 1_000_000).toFixed(6)}）`,
    );
    return;
  }

  // 线上：走 HTTP，本机不连数据库（生产库也不该对本机开放）
  if (args.remote) {
    await pushRemote(args, documents);
    return;
  }

  const orgId = await resolveOrgId(args.org);

  /**
   * 直接 new 依赖，不走 Nest 容器。
   *
   * tsx 用 esbuild 转译，**不生成 design:paramtypes 元数据**（esbuild 不支持
   * emitDecoratorMetadata），Nest 的构造函数注入在脚本里会全部拿到 undefined。
   * 这不是配置问题，是工具链限制。CLI 本来也不需要整个模块图，手动装配更直接。
   */
  const config = new ConfigService();
  const prisma = new PrismaService(config);
  // --query 验证检索时也会走精排；只是灌库的话 rerank 一次都不会被调用
  const rag = new RagService(prisma, new EmbeddingService(config), new RerankService(config));

  try {
    await prisma.$connect();

    const embedding = new EmbeddingService(config);
    if (!embedding.configured) {
      throw new Error('未配置 EMBED_API_KEY，无法灌库。请先在 .env 里补上向量服务的 key');
    }

    console.log(
      `灌库开始：org=${args.org}(${orgId}) 文档=${documents.length} ` +
        `模型=${embedding.model} 维度=${embedding.dim}\n`,
    );

    /**
     * --reset 是给「换 embedding 模型」用的。
     *
     * 不同模型产出的向量不可比，库里旧向量必须全部作废 —— 但增量灌库只会更新
     * 内容变了的文档，没变的会整篇跳过，于是新旧向量混在一张表里。
     * 这时候唯一正确的做法是清空重灌，没有折中方案。
     *
     * 只删 kb_articles，kb_chunks 由外键级联删除。必须显式传 --reset 才执行，
     * 默认永远不做破坏性操作。
     */
    if (args.reset) {
      const removed = await prisma.withTenant(orgId, (tx) =>
        tx.kbArticle.deleteMany({ where: { orgId } }),
      );
      console.log(`已清空旧知识库：${removed.count} 篇文档（块随之级联删除）\n`);
    }

    const summary = await rag.ingest(orgId, documents, { status: args.status });

    for (const doc of summary.documents) {
      const status = doc.skipped ? '跳过（内容未变）' : `${doc.chunks} 块`;
      console.log(`  ${doc.path.padEnd(34)} ${status}`);
    }

    console.log(
      `\n完成：${summary.chunks} 块，${summary.tokens} tokens，` +
        `约 ¥${(summary.costMicros / 1_000_000).toFixed(6)}，用时 ${summary.ms}ms`,
    );

    // --query 让脚本自带验证：灌完立刻问一句，看命中的是不是该命中的
    const question = getArg(process.argv.slice(2), 'query');
    if (question) {
      const result = await rag.search(orgId, question, 5);
      console.log(`\n检索「${question}」（${result.ms}ms，${result.hits.length} 条）`);
      for (const hit of result.hits) {
        console.log(`  ${hit.score.toFixed(3)}  ${hit.sourcePath ?? hit.title} #${hit.seq}`);
        console.log(`         ${hit.content.replace(/\n/g, ' ').slice(0, 90)}…`);
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(`\n灌库失败：${(error as Error).message}`);
  process.exitCode = 1;
});
