import 'reflect-metadata';

import fs from 'node:fs';
import path from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';

import { EmbeddingService } from '../src/ai/embedding';
import { DEFAULT_MIN_SCORE, RagService } from '../src/ai/rag.service';
import { ConfigService } from '../src/config/config.service';
import { loadEnv } from '../src/config/load-env';
import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaService } from '../src/infra/prisma/prisma.service';

/**
 * 知识库检索的离线评估。
 *
 *   pnpm kb:eval -- --org yunqi                    # 默认门槛 0.4
 *   pnpm kb:eval -- --org yunqi --min-score 0      # 不过滤，看纯召回上限
 *   pnpm kb:eval -- --org yunqi --top-k 3
 *
 * 为什么要有这个脚本：改切块、改模型、加 rerank 之后，「感觉准了」不算数，
 * 得有一组固定的问题和一个稳定的数字，否则每次优化都是凭印象。
 *
 * 指标定义（K = topK）：
 *   hit@K  前 K 条里出现了应命中的文档就算命中 —— 召回够不够
 *   MRR    命中排名的倒数取平均 —— 命中得越靠前越高，回答的「第一眼」质量
 *
 * 数据格式：`[{ id, question, expect: [sourcePath...] }]`，expect 是「这些都对」，
 * 命中任意一篇即算对（同一个问题可能两篇文档都答得上）。
 */

interface EvalCase {
  id: string;
  question: string;
  /** 仓库相对路径，与 kb_articles.source_path 一致 */
  expect: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO_ROOT = path.resolve(__dirname, '../../..');

function getArg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** slug → uuid，理由同 ingest-docs.ts：RLS 逼着用 owner 连接查这一次 */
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

function pct(value: number, total: number): string {
  return total === 0 ? '-' : `${((value / total) * 100).toFixed(0)}%`;
}

async function main(): Promise<void> {
  loadEnv();
  const argv = process.argv.slice(2);

  const org = getArg(argv, 'org') ?? 'yunqi';
  const file = path.resolve(REPO_ROOT, getArg(argv, 'file') ?? 'apps/api/eval/rag-questions.json');
  const topK = Number(getArg(argv, 'top-k') ?? 5);
  const minScoreRaw = getArg(argv, 'min-score');
  const minScore = minScoreRaw === undefined ? DEFAULT_MIN_SCORE : Number(minScoreRaw);
  const verbose = argv.includes('--verbose');

  if (!Number.isFinite(topK) || topK < 1) throw new Error('--top-k 必须是正整数');
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
    throw new Error('--min-score 必须在 0–1 之间');
  }

  const cases = JSON.parse(fs.readFileSync(file, 'utf8')) as EvalCase[];
  if (cases.length === 0) throw new Error(`${file} 里没有题目`);

  const orgId = await resolveOrgId(org);

  const config = new ConfigService();
  const prisma = new PrismaService(config);
  const rag = new RagService(prisma, new EmbeddingService(config));

  try {
    await prisma.$connect();

    console.log(
      `评估：org=${org}(${orgId}) 题目=${cases.length} topK=${topK} ` +
        `minScore=${minScore.toFixed(2)}\n`,
    );

    let hitAt1 = 0;
    let hitAt3 = 0;
    let hitAt5 = 0;
    let reciprocalSum = 0;
    let totalMs = 0;
    const misses: { id: string; question: string; actual: string }[] = [];

    for (const item of cases) {
      const result = await rag.search(orgId, item.question, topK, { minScore });
      totalMs += result.ms;

      // 命中判定：前 K 条里第一条属于 expect 的位置，就是它的排名
      const rank =
        result.hits.findIndex((hit) => hit.sourcePath && item.expect.includes(hit.sourcePath)) + 1;

      if (rank > 0) {
        if (rank === 1) hitAt1++;
        // topK < 3/5 时，用实际取回的条数做分母上限，别把「没取那么多」算成没命中
        if (rank <= Math.min(3, topK)) hitAt3++;
        if (rank <= Math.min(5, topK)) hitAt5++;
        reciprocalSum += 1 / rank;
      }

      const best = rank > 0 ? result.hits[rank - 1] : result.hits[0];
      const mark = rank > 0 ? '✓' : '✗';
      const where = best?.sourcePath ?? best?.title ?? '(无结果)';
      console.log(
        `${item.id} ${mark} ${rank > 0 ? `#${rank}` : ' - '} ` +
          `${best ? best.score.toFixed(3) : '  -  '}  ${item.question}\n` +
          `       ← ${where}`,
      );

      if (verbose && result.hits.length > 0) {
        for (const [index, hit] of result.hits.entries()) {
          console.log(
            `      ${index + 1}. ${hit.score.toFixed(3)}  ${hit.sourcePath ?? hit.title} #${hit.seq}`,
          );
        }
      }

      if (rank === 0) {
        const actual = result.hits
          .slice(0, 3)
          .map((hit) => `${hit.sourcePath ?? hit.title}(${hit.score.toFixed(2)})`)
          .join(', ');
        misses.push({ id: item.id, question: item.question, actual: actual || '无结果' });
      }
    }

    const total = cases.length;
    console.log(
      `\nhit@1 ${hitAt1}/${total} (${pct(hitAt1, total)})  ` +
        `hit@3 ${hitAt3}/${total} (${pct(hitAt3, total)})  ` +
        `hit@5 ${hitAt5}/${total} (${pct(hitAt5, total)})  ` +
        `MRR ${(reciprocalSum / total).toFixed(3)}`,
    );
    console.log(`平均检索耗时 ${Math.round(totalMs / total)}ms`);

    if (misses.length > 0) {
      console.log('\n未命中：');
      for (const miss of misses) {
        console.log(`  ${miss.id} ${miss.question}`);
        console.log(`     实际前 3：${miss.actual}`);
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(`\n评估失败：${(error as Error).message}`);
  process.exitCode = 1;
});
