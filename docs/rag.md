# 知识库与 RAG（D22）

一句话：**把文档切碎、变成向量存进 Postgres，提问时先捞出最相关的几段，再让模型照着这几段回答。**

这一页要说清四件事：为什么这么选、数据怎么进库、检索怎么算、以及查不准的时候从哪儿下手。

---

## 为什么 embedding 要单独接一家

DeepSeek 只做对话，**没有 `/embeddings` 接口**。所以对话和向量必然是两套配置、两个厂商：

| 用途 | 厂商 | 模型 | 价格 |
|---|---|---|---|
| 对话 / agent | DeepSeek | `deepseek-flash` | 2 元 / 百万输入 token |
| 向量化 | 阿里云百炼 | `text-embedding-v4` | 0.514 元 / 百万 token |

选百炼的三个现实理由：

1. **OpenAI 兼容**。请求体和返回结构和 `/chat/completions` 一个套路，客户端代码不用为它单独写一套解析。
2. **国内直连**。不用代理，延迟低，灌库时几百次请求不至于卡在网络上。
3. **支持指定维度**。`text-embedding-v4` 可以输出 2048 / 1536 / 1024 等档位，正好对上 `kb_chunks.embedding vector(1024)`；换 BGE-M3（硅基流动）也是 1024 维，改三行环境变量就能切。

**维度是绑死的**：不同模型产出的向量空间互不可比。换模型不是「重新算一遍」，而是「整库作废重灌」，所以 `EMBED_DIM` 必须和列宽一致，客户端还会逐条校验返回维度 —— 对不上直接报错，绝不让 2048 维的向量塞进 1024 维的列（那会写入失败）或者被截断（那会静默变成垃圾）。

---

## 链路

```
离线（灌库，pnpm kb:ingest）
  docs/*.md
     │  chunkMarkdown：按标题分节 → 按段落装箱 → 超长按句子切 → 相邻块重叠 80 字
     ▼
  273 个 chunk（约 5.06 万 token）
     │  POST /v1/embeddings，10 条一批，逐批拿回 1024 维向量
     ▼
  kb_articles（原文）+ kb_chunks（块 + embedding vector(1024) + hnsw 索引）

在线（提问）
  "打印机连不上怎么办"
     │  embedding
     ▼
  select ... order by embedding <=> $vec limit 5   ← 余弦距离，越小越近
     │  拼进 prompt（带 source_path 与章节）
     ▼
  模型回答 + 出处
```

---

## 切块：为什么是 500 字 / 80 字重叠

切块是整条链路里**最容易悄悄坏掉**的一环。切坏了不会报错，检索照样返回 5 条，只是条条答非所问 —— 最后表现成「模型胡说」，所有人跑去调 prompt，真正的原因在切块。

所以规则写死在 `apps/api/src/ai/chunking.ts`，并且有单测：

| 规则 | 值 | 为什么 |
|---|---|---|
| 按标题分节 | `#`~`######` | 切点落在「这段在讲什么」的边界上，比按字数切准得多 |
| 段落装箱 | 空行分段 | 一段一个意思，跨段拼在一起向量会被平均掉 |
| 超长按句子切 | `。！？；!?;` | 一整段 2000 字先拆句再装箱，否则一句话被劈成两半，两半都召不回来 |
| 单块上限 | 500 字符 | 太长会把多个主题压成一个平均向量，谁都不像 |
| 相邻重叠 | 80 字符 | 切点常落在句子中间，重叠是召回率的保险 |
| 尾块合并 | < 120 字并进上一块 | 避免「半句话」占一个检索位 |

两个细节：

- **每个块前面带标题路径**：`〔部署手册 / 上线 / 回滚〕`。同一段话在「安装」和「卸载」里含义完全不同，这个前缀同时给了模型上下文和向量语义。
- **代码块不参与切分**。围栏内的空行不是段落边界，`# 注释` 也不是标题 —— 这两条不单独处理的话，所有 Python 示例都会被切得七零八落。

---

## 入库：幂等、可重入、不占着事务调接口

`RagService.ingest()` 的顺序是刻意的：

1. **先比内容**。同一 `source_path` 的内容逐字相同且 `indexed_at` 有值 → 整篇跳过，一块钱都不花。重跑灌库是安全操作。
2. **事务里换块**。删旧块、插新块（`embedding` 先留空）。内容改一个字也整篇重建 —— 改一个字可能移动切点，增量对齐的复杂度不值得。
3. **事务外算向量**。一次灌库要打几十批上游接口，每批几百毫秒。**把网络请求包进事务**意味着连接被占几十秒，还会挡住 vacuum。
4. **写回向量**。一条 `update ... from (values ...)`，100 行一批，不是逐行 update（线上跨可用区时逐行就是秒级）。
5. **最后才标 `indexed_at`**。中途失败的话，这篇文档下次会被重新处理，而不是被当成「已索引」永久跳过 —— 那才是真正查不出来的脏数据。

灌库命令：

```bash
pnpm kb:ingest -- --org yunqi                 # 增量灌 docs/
pnpm kb:ingest -- --org yunqi --dry-run       # 只切块，不打网络、不花钱
pnpm kb:ingest -- --org yunqi --only ai-chat  # 只灌名字含 ai-chat 的文件
pnpm kb:ingest -- --org yunqi --reset         # 清空该组织知识库后重灌（换模型时用）
pnpm kb:ingest -- --org yunqi --query "死循环怎么防"   # 灌完立刻检索验证
```

脚本直接 `new` 依赖，不走 Nest 容器 —— tsx 用 esbuild 转译，**不生成 `design:paramtypes`**，构造函数注入在脚本里会全部拿到 `undefined`。这不是配置问题，是工具链限制。

### 往线上灌

生产镜像是 `pnpm deploy --prod`，既没有 tsx 也没有 `scripts/`，这个脚本在服务器上跑不了。所以加了 `--remote`：本机读文件，按 HTTP 调 `POST /ai/kb/ingest`，切块与向量化都在服务端做。

```bash
# token 是管理员的 access token（15 分钟有效，够跑完一批）
pnpm kb:ingest -- --org yunqi --remote https://api.xin2win.top --token <jwt>
# 或者先 export KB_TOKEN=<jwt>，命令行里就不出现 token
```

两个坑：

- **请求体上限**：服务端单批最多 40 篇 / 100 万字符（中文约 3MB），而 Express 默认只收 100kb。已在 `app.setup.ts` 里把 json 上限调到 4mb（nginx 是 12m），并有回归测试 `request-body-limit.e2e-spec.ts` 盯着。若再降到默认值，灌库会在进 controller 之前 413。
- **`--reset` 不能远程用**：服务端没有「清空知识库」接口，这是故意的。要清库只能在有数据库权限的地方操作。

---

## 检索：`<=>` 是什么，score 怎么读

```sql
select c.id, c.content, a.title, a.source_path,
       1 - (c.embedding <=> $1::vector) as score
from kb_chunks c
join kb_articles a on a.id = c.article_id
where c.org_id = $2::uuid
  and a.status = 'published'
  and c.embedding is not null
order by c.embedding <=> $1::vector
limit 5;
```

- `<=>` 是**余弦距离**，范围 0–2，0 表示方向完全一致。
- `1 - 距离` 就是余弦相似度。归一化向量的情况下落在 0–1：**0.5 以上算相关，0.35 以下基本是噪声**。这个阈值因模型而异，换模型必须重新标定，不能照抄。
- **必须设相关性门槛**。向量检索是「取最近的 K 个邻居」，不是「取够像的 K 个」——库里 273 块，问「鸡蛋炒面」照样能排出一个第一名，只是分数只有 0.2x。不设门槛就会把垃圾当命中展示，agent 还会拿它编步骤。默认 `minScore=0.4`，见 `DEFAULT_MIN_SCORE`。
- 索引是 `hnsw (embedding vector_cosine_ops)`，建完即可用，不需要像 ivfflat 那样先有数据再调 `lists`。
- `where org_id` 在 SQL 里又写了一遍，不是冗余：RLS 是最后一道闸，但 HNSW 的过滤发生在扫描之后，明确写出租户能让规划器先缩小范围。

排序用的是距离而不是相似度（`order by ... <=> ...` 而不是 `order by score desc`），因为只有前者能走索引。

---

## 接口

```
POST /api/v1/orgs/:orgId/ai/search      # 语义检索，所有成员
GET  /api/v1/orgs/:orgId/ai/kb/stats    # 规模指标
POST /api/v1/orgs/:orgId/ai/kb/ingest   # 灌库，仅 owner/admin，2 次/分钟
```

`search` 的入参是 `{ question, topK?, minScore? }`。`minScore` 默认 0.4，传 `0` 表示不过滤——排查「为什么没命中」时用它看原始分数分布。

`search` 的响应：

```json
{
  "data": {
    "question": "打印机连不上怎么办",
    "model": "text-embedding-v4",
    "hits": [
      {
        "title": "客户端异常处理手册",
        "sourcePath": "docs/handbook/client.md",
        "seq": 3,
        "score": 0.612,
        "content": "〔客户端异常处理手册 / 打印机 / 排查顺序〕\n先看 ..."
      }
    ],
    "tokens": 28,
    "ms": 40
  }
}
```

同一个能力也包成了 agent 工具 `search_docs`（见 `GET /ai/tools`）。模型自己决定要不要查，返回里带 `source` 和 `section`，提示词要求它回答时写出处。**RAG 和 agent 不是两条线，是一条**：检索是工具，loop 是调度。

---

## 成本

| 动作 | 量 | 花费 |
|---|---|---|
| 灌整个 docs/（15 篇） | 273 块 / 5.06 万 token | 约 ¥0.026（实测 12835ms） |
| 一次检索 | 16 token 左右 | 可忽略（约 ¥0.000008，实测 400ms） |
| 一次带检索的 agent 回答 | 4000 输入 + 900 输出 | 约 ¥0.007 |

灌库的钱一次性，提问的钱是持续的。真正的成本大头始终是**对话 token**，不是向量。

灌库和检索的向量调用都会写一条 `ai_runs`（`kind='embed'`），和对话的账共用一张表，前端 `GET` 统计和运维排查都能对上。两个细节：

- 内容没变的重复灌库**不记账**（tokens=0 的 0 花费行只是噪声）。
- 超时分两套，别混用：灌库 `EMBED_TIMEOUT_MS` 默认 30s（一篇文档几十批，慢点无所谓）；检索走 `EmbeddingService.embedQuery`，用 `EMBED_QUERY_TIMEOUT_MS` 默认 6s、只重试 1 次。之前两者共用一个 30s，遇上向量服务偶发变慢时用户要等 31s（首请求吃满超时 + 重试 1.4s 成功）。现在检索最坏约 12s 就给出明确失败，不再让页面干等。

---

## 评估：先有尺子，再谈优化

```bash
pnpm kb:eval -- --org yunqi             # 默认 minScore 0.4、topK 5
pnpm kb:eval -- --org yunqi --top-k 3
pnpm kb:eval -- --org yunqi --min-score 0 --verbose   # 看不过滤时的真实分数分布
```

题库在 `apps/api/eval/rag-questions.json`：20 条问题，每条标了「应命中的 sourcePath」，命中其中任意一篇即算对。指标定义：

- **hit@K**：前 K 条里有没有正确文档 —— 召回够不够。
- **MRR**：命中排名的倒数取平均 —— 正确答案排得越靠前越高。

当前基线（15 篇 / 281 块，minScore 0.4，topK 5）：

| 指标 | 数值 |
|---|---|
| hit@1 | 15/20（75%） |
| hit@3 | 19/20（95%） |
| hit@5 | 20/20（100%） |
| MRR | 0.846 |
| 平均检索耗时 | 约 190ms |

**怎么读这张表**：hit@5 已经 100%，说明「文档级召回」不是瓶颈，5 题的第一名不是答案所在文档（q02 排 2、q07 排 3、q09 排 4、q11 排 3、q12 排 2）。所以后续优化的目标应盯 **hit@1 和 MRR**，而不是 hit@5 —— rerank 的价值就是把第 2、3 名提到第 1 名，hit@5 可能一点不动。

局限也说清楚：这 20 题是「一题对一篇」的问法，比真实提问容易（真实提问经常跨两篇）。想要更硬的指标，加「需要综合两篇文档」的题，但那就不是单文档命中能判的了。

---

## 查不准时按这个顺序排查

| 现象 | 先看什么 | 常见原因 |
|---|---|---|
| 什么都查不到 | `GET /ai/kb/stats` 的 `embedded` 是否为 0 | 没灌库 / 灌库中断在算向量那步 / 文章是 `draft`（检索只认 published） |
| 命中的全是不相关段落 | 用 `/ai/search` 直接看命中内容 | 切块把一段话切散了；或查询太短（一句话比三个关键词强） |
| 明明有这段却排在第 8 位 | 看 score 分布 | 该块没有标题路径前缀；或 topK 太小 |
| 换了模型后全线崩 | `EMBED_DIM` 与列宽 | 新旧向量混在一张表，必须 `--reset` 重灌 |
| 503 `AI_NOT_CONFIGURED` | `EMBED_API_KEY` | 向量服务和对话服务是两个 key，别只配一个 |
| 该命中的一条都不返回 | 传 `minScore: 0` 看原始分数 | 门槛偏高（换 embedding 模型后必须重新标定），或问句太短太泛 |

---

## 验收

```bash
# 1. 只切块，确认没把文档切碎
pnpm kb:ingest -- --org yunqi --dry-run

# 2. 真灌（需要 EMBED_API_KEY），并立刻检索
pnpm kb:ingest -- --org yunqi --query "agent 怎么防止死循环"

# 3. 重跑一次，应该全部「跳过（内容未变）」且 tokens=0
pnpm kb:ingest -- --org yunqi

# 4. 接口层
curl -X POST "$API/orgs/$ORG/ai/search" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"question":"回滚流程是什么","topK":5}'

# 5. 前端：/kb 页面直接看命中段落与分数
```

---

## 面试怎么答

**「RAG 的完整链路？」**

> 离线：文档切块 → 每块算 embedding → 存进向量库并建近似最近邻索引。在线：问题算 embedding → 按余弦距离召回 topK →（可选）rerank → 和问题一起拼进 prompt → 生成时要求标出处。工程上真正难的不是调 API，是切块粒度、幂等重灌、以及换模型时整库重建。

**「为什么不直接把文档全塞进上下文？」**

> 三个原因：成本（每次提问都重发全量）、延迟（长上下文首字更慢）、精度（长上下文中间段容易被忽略）。而且文档一改就要重发，检索只需要重灌那一段。

**「为什么用 HNSW 不用 ivfflat？」**

> ivfflat 要先有数据才能建索引，还得调 `lists` 参数、查询时调 `probes`；HNSW 建完即可用，召回和延迟都更稳。代价是建索引慢、占内存。数据量在百万级以下，HNSW 是默认答案。

**「怎么保证多租户不串数据？」**

> 三道：`withTenant` 设 `app.org_id` GUC → Prisma 查询带 `orgId` → 数据库 RLS 兜底。检索 SQL 里再显式写一次 `org_id`，既为性能也为「万一 RLS 被关掉」。
