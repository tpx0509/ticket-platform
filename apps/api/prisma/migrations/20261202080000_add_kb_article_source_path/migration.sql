-- 知识库文档的来源标识，用于「同一篇文档重复灌库只更新、不新增」。
--
-- 为什么不靠 title 去重：标题会改，两篇不同目录的文档也可能同名。
-- 路径（或外部 URL）才是稳定标识。
--
-- 可空 + 唯一索引：手工在后台建的文章没有来源（NULL），
-- 而 PG 的唯一索引把 NULL 视作互不相等，所以这些行不会互相冲突；
-- 有来源的文档在同一组织内必须唯一。
ALTER TABLE "kb_articles" ADD COLUMN "source_path" text;

CREATE UNIQUE INDEX "kb_articles_org_id_source_path_key"
  ON "kb_articles" ("org_id", "source_path");
