import 'reflect-metadata';

import fs from 'node:fs';
import path from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';

import { EmbeddingService } from '../src/ai/embedding';
import { RagService, type SearchHit } from '../src/ai/rag.service';
import { RerankService } from '../src/ai/rerank';
import { ConfigService } from '../src/config/config.service';
import { loadEnv } from '../src/config/load-env';
import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaService } from '../src/infra/prisma/prisma.service';

/**
 * 知识库检索的离线评估。
 *
 *   pnpm kb:eval -- --org yunqi                  # 跟随当前配置（默认走精排）
 *   pnpm kb:eval -- --org yunqi --no-rerank      # 强制只用向量，看基线
 *   pnpm kb:eval -- --org yunqi --compare        # 一次跑两种，直接出对比表
 *   pnpm kb:eval -- --org yunqi --min-score 0    # 不过滤，看纯召回上限
 *
 * 为什么要有这个脚本：改切块、改模型、加 rerank 之后，「感觉准了」不算数，
 * 得有一组固定的问题和一个稳定的数字，否则每次优化都是凭印象。
 *
 * 指标定义：
 *   hit@K   前 K 条里出现了应命中的文档就算命中 —— 召回够不够
 *   MRR     命中排名的倒数取平均 —— 命中得越靠前越高，回答的「第一眼」质量
 *   拒绝率  负样本（expect 为空 = 库里本来就没有）返回 0 条的比例
 *
 * 注意 hit@5 对排序类优化不敏感：向量召回本来就是 100%，加精排它一动不动。
 * 评判精排只看 hit@1 和 MRR，这两个才反映「第一名对不对」。
 *
 * 数据格式：`[{ id, question, expect: [sourcePath...] }]`，expect 是「这些都对」，
 * 命中任意一篇即算对（同一个问题可能两篇文档都答得上）；expect 为空表示负样本。
 */

interface EvalCase {
  id: string;
  question: string;
  /** 仓库相对路径，与 kb_articles.source_path 一致；空数组 = 期望查不到 */
  expect: string[];
}

interface CaseResult {
  id: string;
  question: string;
  /** 负样本（expect 为空）：只看返回条数，不看排名 */
  negative: boolean;
  /** 命中排名，0 = 没命中 */
  rank: number;
  /** 文档级排名：同一篇文档的多个段落只算一次 */
  docRank: number;
  /** 返回了几条，负样本里 0 才是对的 */
  returned: number;
  score: number;
  where: string;
  /** 完整的前 K 条，--verbose 时打印，用来查「为什么排成这样」 */
  topHits: { where: string; score: number; vectorScore?: number }[];
}

interface Metrics {
  label: string;
  positive: number;
  negative: number;
  hitAt1: number;
  hitAt3: number;
  hitAt5: number;
  /** 文档级 hit@1：挑出前 K 条里出现的第一篇正确文档，去掉同篇重复段落的影响 */
  docAt1: number;
  mrr: number;
  rejected: number;
  avgMs: number;
  results: CaseResult[];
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

/**
 * 跑一遍全部题目。
 *
 * minScore 传 undefined 是有意的：门槛该由「这一遍有没有走精排」决定，
 * 在这层写死一个数字，等于拿余弦的尺子去量精排的分数。
 */
async function evaluate(
  cases: EvalCase[],
  orgId: string,
  rag: RagService,
  label: string,
  opts: { topK: number; minScore?: number; rerank?: boolean },
): Promise<Metrics> {
  const results: CaseResult[] = [];
  let hitAt1 = 0;
  let hitAt3 = 0;
  let hitAt5 = 0;
  let docAt1 = 0;
  let reciprocalSum = 0;
  let rejected = 0;
  let totalMs = 0;
  let positive = 0;
  let negative = 0;

  const topHitsOf = (hits: { sourcePath: string | null; title: string; score: number; vectorScore?: number }[]) =>
    hits.map((hit) => ({
      where: hit.sourcePath ?? hit.title,
      score: hit.score,
      vectorScore: hit.vectorScore,
    }));

  for (const item of cases) {
    const result = await rag.search(orgId, item.question, opts.topK, {
      minScore: opts.minScore,
      rerank: opts.rerank,
    });
    totalMs += result.ms;

    // expect 为空 = 负样本：库里本来就没有对应内容，正确表现是「一条都不给」
    if (item.expect.length === 0) {
      negative++;
      if (result.hits.length === 0) rejected++;
      results.push({
        id: item.id,
        question: item.question,
        negative: true,
        rank: 0,
        docRank: 0,
        returned: result.hits.length,
        score: result.hits[0]?.score ?? 0,
        where: result.hits[0]?.sourcePath ?? result.hits[0]?.title ?? '(无结果)',
        topHits: topHitsOf(result.hits),
      });
      continue;
    }

    positive++;
    // 段落级排名：前 K 条里第一条属于 expect 的位置
    const rank =
      result.hits.findIndex((hit) => hit.sourcePath && item.expect.includes(hit.sourcePath)) + 1;
    // 文档级排名：同一篇文档的多个段落只算一次，更贴近「用户看到的出处对不对」
    const docRank = docOrderOf(result.hits).findIndex((path) => item.expect.includes(path)) + 1;
    if (docRank === 1) docAt1++;

    if (rank > 0) {
      if (rank === 1) hitAt1++;
      // topK < 3/5 时用实际取回的条数做上限，别把「没取那么多」算成没命中
      if (rank <= Math.min(3, opts.topK)) hitAt3++;
      if (rank <= Math.min(5, opts.topK)) hitAt5++;
      reciprocalSum += 1 / rank;
    }

    const best = rank > 0 ? result.hits[rank - 1] : result.hits[0];
    results.push({
      id: item.id,
      question: item.question,
      negative: false,
      rank,
      docRank,
      returned: result.hits.length,
      score: best?.score ?? 0,
      where: best?.sourcePath ?? best?.title ?? '(无结果)',
      topHits: topHitsOf(result.hits),
    });
  }

  return {
    label,
    positive,
    negative,
    hitAt1,
    hitAt3,
    hitAt5,
    docAt1,
    mrr: positive === 0 ? 0 : reciprocalSum / positive,
    rejected,
    avgMs: cases.length === 0 ? 0 : Math.round(totalMs / cases.length),
    results,
  };
}

function printSummary(metrics: Metrics): void {
  console.log(
    `\n[${metrics.label}] ` +
      `hit@1 ${metrics.hitAt1}/${metrics.positive} (${pct(metrics.hitAt1, metrics.positive)})  ` +
      `hit@3 ${metrics.hitAt3}/${metrics.positive}  hit@5 ${metrics.hitAt5}/${metrics.positive}  ` +
      `MRR ${metrics.mrr.toFixed(3)}`,
  );
  console.log(
    `         文档级 hit@1 ${metrics.docAt1}/${metrics.positive}  ` +
      `负样本拒绝 ${metrics.rejected}/${metrics.negative}  平均耗时 ${metrics.avgMs}ms`,
  );
}

/** 按 sourcePath 去重，保留第一次出现的顺序 —— 文档级排名的依据 */
function docOrderOf(hits: SearchHit[]): string[] {
  const seen = new Set<string>();
  const order: string[] = [];
  for (const hit of hits) {
    const key = hit.sourcePath ?? hit.title;
    if (seen.has(key)) continue;
    seen.add(key);
    order.push(key);
  }
  return order;
}

function printDetail(metrics: Metrics, verbose = false): void {
  console.log('');
  for (const item of metrics.results) {
    // 负样本：0 条是正确表现，有结果才是错
    if (item.negative) {
      const mark = item.returned === 0 ? '✓ 正确拒绝' : `✗ 误命中 ${item.returned} 条`;
      console.log(`${item.id} ${mark}  ${item.question}`);
      if (item.returned > 0) console.log(`       ← ${item.score.toFixed(3)} ${item.where}`);
      continue;
    }
    if (item.returned === 0) {
      // 正样本返回 0 条 = 过度过滤，通常是门槛定太高
      console.log(`${item.id} ✗  -   (被门槛过滤)  ${item.question}`);
      continue;
    }
    const mark = item.rank > 0 ? '✓' : '✗';
    console.log(
      `${item.id} ${mark} ${item.rank > 0 ? `#${item.rank}` : ' - '} ` +
        `${item.score.toFixed(3)}  ${item.question}\n       ← ${item.where}`,
    );
    if (verbose) {
      for (const [index, hit] of item.topHits.entries()) {
        const vector = hit.vectorScore === undefined ? '' : ` (向量 ${hit.vectorScore.toFixed(3)})`;
        console.log(`      ${index + 1}. ${hit.score.toFixed(3)}${vector}  ${hit.where}`);
      }
    }
  }
}

/** 对比表：把两遍的结果按题号对齐，标出哪些题变了 */
function printCompare(baseline: Metrics, reranked: Metrics): void {
  const byId = new Map(baseline.results.map((item) => [item.id, item]));
  const improved: string[] = [];
  const worsened: string[] = [];

  for (const item of reranked.results) {
    const before = byId.get(item.id);
    if (!before) continue;

    // 负样本看的是「有没有返回」，不是排名
    if (item.negative) {
      if (before.returned > 0 && item.returned === 0) improved.push(`${item.id} 正确拒绝`);
      if (before.returned === 0 && item.returned > 0) {
        worsened.push(`${item.id} 误命中 ${item.returned} 条`);
      }
      continue;
    }

    if (item.rank === 0 && before.rank === 0) continue;

    // rankValue 越大越好（1 名 = 1，2 名 = 0.5），所以差值 > 0 才是变好
    const delta = rankValue(item.rank) - rankValue(before.rank);
    if (delta > 0) improved.push(`${item.id} #${before.rank || '-'} → #${item.rank || '-'}`);
    if (delta < 0) worsened.push(`${item.id} #${before.rank || '-'} → #${item.rank || '-'}`);
  }

  const delta = (a: number, b: number) => {
    const diff = b - a;
    return diff === 0 ? '0' : diff > 0 ? `+${diff}` : `${diff}`;
  };

  const row = (label: string, cells: string[]) => `${label.padEnd(12)} ${cells.join('  ')}`;
  console.log('\n对比');
  console.log(row('', ['hit@1 '.padEnd(7), '文档@1'.padEnd(7), 'hit@5'.padEnd(7), 'MRR'.padEnd(7), '耗时']));
  for (const m of [baseline, reranked]) {
    console.log(
      row(m.label, [
        `${m.hitAt1}/${m.positive}`.padEnd(7),
        `${m.docAt1}/${m.positive}`.padEnd(7),
        `${m.hitAt5}/${m.positive}`.padEnd(7),
        m.mrr.toFixed(3).padEnd(7),
        `${m.avgMs}ms`,
      ]),
    );
  }
  console.log(
    row('变化', [
      delta(baseline.hitAt1, reranked.hitAt1).padEnd(7),
      delta(baseline.docAt1, reranked.docAt1).padEnd(7),
      delta(baseline.hitAt5, reranked.hitAt5).padEnd(7),
      `${reranked.mrr - baseline.mrr >= 0 ? '+' : ''}${(reranked.mrr - baseline.mrr).toFixed(3)}`,
    ]),
  );
  console.log(
    row('负样本拒绝', [`${baseline.rejected}/${baseline.negative} → ${reranked.rejected}/${reranked.negative}`]),
  );

  if (improved.length > 0) console.log(`\n排名变好：${improved.join('  ')}`);
  if (worsened.length > 0) console.log(`排名变差：${worsened.join('  ')}`);
}

/** 排名转成越大越好的数值，0（未命中）当成比最后一名还差 */
function rankValue(rank: number): number {
  return rank === 0 ? -100 : 1 / rank;
}

async function main(): Promise<void> {
  loadEnv();
  const argv = process.argv.slice(2);

  const org = getArg(argv, 'org') ?? 'yunqi';
  const file = path.resolve(REPO_ROOT, getArg(argv, 'file') ?? 'apps/api/eval/rag-questions.json');
  const topK = Number(getArg(argv, 'top-k') ?? 5);
  const minScoreRaw = getArg(argv, 'min-score');
  const minScore = minScoreRaw === undefined ? undefined : Number(minScoreRaw);
  const compare = argv.includes('--compare');
  const noRerank = argv.includes('--no-rerank');
  const verbose = argv.includes('--verbose');

  if (!Number.isFinite(topK) || topK < 1) throw new Error('--top-k 必须是正整数');
  if (minScore !== undefined && (!Number.isFinite(minScore) || minScore < 0 || minScore > 1)) {
    throw new Error('--min-score 必须在 0–1 之间');
  }

  const cases = JSON.parse(fs.readFileSync(file, 'utf8')) as EvalCase[];
  if (cases.length === 0) throw new Error(`${file} 里没有题目`);

  const orgId = await resolveOrgId(org);

  const config = new ConfigService();
  const prisma = new PrismaService(config);
  const rerankService = new RerankService(config);
  const rag = new RagService(prisma, new EmbeddingService(config), rerankService);

  try {
    await prisma.$connect();

    const negative = cases.filter((item) => item.expect.length === 0).length;
    console.log(
      `评估：org=${org}(${orgId}) 题目=${cases.length}（负样本 ${negative}） topK=${topK}` +
        `${minScore === undefined ? ' 门槛=按模式默认' : ` 门槛=${minScore.toFixed(2)}`}`,
    );
    console.log(
      `精排配置：enabled=${config.get('RERANK_ENABLED')} available=${rerankService.configured} ` +
        `model=${rerankService.model} 候选=${rerankService.candidates} ` +
        `门槛=${rerankService.minScore}`,
    );

    if (compare) {
      // 两遍都关掉/打开精排，门槛各自用默认，这样比的是「策略」，不是「参数」
      const baseline = await evaluate(cases, orgId, rag, '纯向量', {
        topK,
        minScore,
        rerank: false,
      });
      const reranked = await evaluate(cases, orgId, rag, '向量+精排', {
        topK,
        minScore,
        rerank: true,
      });
      printCompare(baseline, reranked);
      if (verbose) {
        printDetail(baseline, true);
        printDetail(reranked, true);
      }
      return;
    }

    const metrics = await evaluate(cases, orgId, rag, noRerank ? '纯向量' : '向量+精排', {
      topK,
      minScore,
      rerank: noRerank ? false : undefined,
    });
    printSummary(metrics);
    printDetail(metrics, verbose);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(`\n评估失败：${(error as Error).message}`);
  process.exitCode = 1;
});
