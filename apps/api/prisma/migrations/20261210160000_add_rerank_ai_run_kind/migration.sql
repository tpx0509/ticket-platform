-- ai_runs.kind 原来只允许 classify / suggest / embed / ask。
-- D23 引入精排（rerank）后需要单独记一类：
-- 向量和精排是两个模型、两套单价，混进 embed 里就再也算不清各自花了多少。
ALTER TABLE "ai_runs" DROP CONSTRAINT IF EXISTS "ai_runs_kind_ck";
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_kind_ck"
  CHECK ("kind" IN ('classify', 'suggest', 'embed', 'ask', 'rerank'));
