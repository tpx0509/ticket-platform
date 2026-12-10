# 接口契约 v1

版本：v1（2026-11-02）
Base URL：`/api/v1`
状态：已定稿。类型定义落在 `packages/shared/src/contracts`，前后端引同一份。

## 全局约定

- 所有接口返回统一信封，见 [响应格式](response-format.md)。
- 所有需要登录的接口接受 `Authorization: Bearer <access_token>`。
- 所有组织内资源接口路径都带 `orgId`，服务端据此做租户隔离与权限校验。
- 写操作（`POST` / `PATCH` / `DELETE`）必须带 `Idempotency-Key` 头的情况：创建工单、上传附件。其余不要求。
- 列表接口一律游标分页，参数 `cursor` 与 `limit`（默认 20，上限 100）。
- 时间一律 ISO 8601 带时区，如 `2026-11-02T07:30:00.000Z`。

## 权限矩阵

| 角色 | 读工单 | 写工单 | 指派 | 管理成员 | 管理知识库 | 读内部备注 |
|---|---|---|---|---|---|---|
| `owner` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `admin` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `agent` | ✓ | ✓ | ✗ | ✗ | ✗ | ✓ |
| `viewer` | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ |

---

## 认证 `/auth`

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/auth/register` | 注册。成功后直接返回 access token 并种下 refresh cookie |
| POST | `/auth/login` | 登录 |
| POST | `/auth/refresh` | 用 cookie 中的 refresh token 换新 access token，并轮换 refresh |
| POST | `/auth/logout` | 吊销当前 refresh token，清 cookie |
| POST | `/auth/logout-all` | 吊销该用户全部 refresh token |
| GET | `/auth/me` | 当前用户信息 + 所属组织列表 |

`POST /auth/register`

```jsonc
// 请求
{ "email": "a@b.com", "password": "至少 8 位", "name": "张三" }
// 响应 201
{
  "data": {
    "user": { "id": "uuid", "email": "a@b.com", "name": "张三" },
    "accessToken": "eyJ...",
    "expiresIn": 900
  }
}
```

`POST /auth/login` 请求体同上（不含 `name`）。失败一律返回 `401 AUTH_INVALID_CREDENTIALS`，不区分"用户不存在"和"密码错误"——区分开等于提供账号枚举接口。

`GET /auth/me` 响应：

```jsonc
{
  "data": {
    "user": { "id": "uuid", "email": "a@b.com", "name": "张三" },
    "organizations": [
      { "id": "uuid", "name": "某某科技", "slug": "acme", "role": "owner" }
    ]
  }
}
```

---

## 组织 `/orgs`

| 方法 | 路径 | 权限 |
|---|---|---|
| GET | `/orgs` | 登录用户 |
| POST | `/orgs` | 登录用户 |
| GET | `/orgs/:orgId` | 成员 |
| PATCH | `/orgs/:orgId` | owner / admin |
| GET | `/orgs/:orgId/members` | 成员 |
| POST | `/orgs/:orgId/members` | owner / admin |
| PATCH | `/orgs/:orgId/members/:userId` | owner / admin |
| DELETE | `/orgs/:orgId/members/:userId` | owner / admin |

`POST /orgs`：

```jsonc
{ "name": "某某科技", "slug": "acme" }
```

创建者的 membership 在同一个事务里以 `owner` 写入——组织不能出现没有归属的孤儿记录。

`POST /orgs/:orgId/members`：

```jsonc
{ "email": "b@c.com", "name": "李四", "role": "agent" }
```

若该邮箱已有账号，直接建立 membership（`status=active`）；否则创建用户并置 `status=invited`。

`PATCH /orgs/:orgId/members/:userId`：

```jsonc
{ "role": "admin" }
```

约束：不能把最后一个 `owner` 降级，返回 `409 ORG_LAST_OWNER`。

---

## 工单 `/orgs/:orgId/tickets`

| 方法 | 路径 | 权限 |
|---|---|---|
| GET | `/orgs/:orgId/tickets` | 成员 |
| POST | `/orgs/:orgId/tickets` | admin / agent |
| GET | `/orgs/:orgId/tickets/:id` | 成员 |
| PATCH | `/orgs/:orgId/tickets/:id` | admin / agent |
| POST | `/orgs/:orgId/tickets/:id/status` | admin / agent |
| POST | `/orgs/:orgId/tickets/:id/assign` | admin |
| GET | `/orgs/:orgId/tickets/:id/events` | 成员 |
| GET | `/orgs/:orgId/stats` | 成员 |

`GET /orgs/:orgId/tickets` 查询参数：

| 参数 | 说明 |
|---|---|
| `status` | 逗号分隔，如 `open,pending` |
| `priority` | 同上 |
| `assigneeId` | uuid 或字面量 `me` / `unassigned` |
| `category` | |
| `q` | 关键词，走标题模糊 + 正文全文 |
| `cursor` / `limit` | 分页 |

响应：

```jsonc
{
  "data": [
    {
      "id": "uuid",
      "number": 1024,
      "subject": "导出报表报错",
      "status": "open",
      "priority": "high",
      "category": "bug",
      "requester": { "id": "uuid", "name": "张三" },
      "assignee": null,
      "commentCount": 3,
      "createdAt": "2026-11-02T07:30:00.000Z",
      "updatedAt": "2026-11-02T09:10:00.000Z"
    }
  ],
  "meta": { "nextCursor": "eyJjcmVhdGVkQXQiOi...", "hasMore": true, "requestId": "..." }
}
```

游标为 `(created_at, id)` 的 base64 编码。不用 offset：工单会持续插入，翻页时 offset 会导致重复与遗漏。

`GET /orgs/:orgId/tickets/:id` 响应：

```jsonc
{
  "data": {
    "id": "uuid",
    "number": 1,
    "subject": "API 返回 429 限流",
    "description": "完整正文",
    "status": "pending",
    "priority": "urgent",
    "category": "客户端异常",
    "source": "web",
    "requester": { "id": "uuid", "name": "许清和" },
    "assignee": { "id": "uuid", "name": "周砚" },   // 未指派为 null
    "firstResponseAt": null,
    "slaDueAt": null,
    "resolvedAt": null,
    "closedAt": null,
    "createdAt": "2026-10-23T02:02:54.063Z",
    "updatedAt": "2026-10-23T02:02:54.063Z"
  }
}
```

**以下三种情况返回完全相同的 `404 TICKET_NOT_FOUND`，不返回 403：**

1. id 从来没存在过
2. id 存在但已软删（`deleted_at` 非空）
3. id 存在但属于别的组织

403 等于确认「这个 id 存在，只是不归你」，攻击者能据此摸出别人的数据轮廓。做法是让租户条件进查询，而不是查出来之后再比较：`findFirst({ where: { id, orgId } })`，而不是 `findUnique({ where: { id } })` 再加一个 `if`。

路径里的 `orgId` 与 `id` 必须是 uuid，格式不合法直接 `400 COMMON_VALIDATION_FAILED`，不查库。

`POST /orgs/:orgId/tickets`：

```jsonc
{
  "subject": "导出报表报错",
  "description": "点击导出后 500",
  "priority": "high",
  "source": "web"
}
```

`POST /orgs/:orgId/tickets/:id/status`：

```jsonc
{ "status": "resolved", "note": "已修复，等待确认" }
```

合法流转（其余组合返回 `422 TICKET_INVALID_TRANSITION`）：

```
open      → pending | resolved | closed
pending   → open | resolved | closed
resolved  → open | closed
closed    → open
```

`GET /orgs/:orgId/stats`：

```jsonc
{
  "data": {
    "byStatus": { "open": 12, "pending": 3, "resolved": 40, "closed": 88 },
    "byPriority": { "urgent": 2, "high": 8, "normal": 30, "low": 6 },
    "opened7d": 21,
    "resolved7d": 18,
    "avgFirstResponseMinutes": 42,
    "avgResolutionMinutes": 310
  }
}
```

---

## 评论 `/orgs/:orgId/tickets/:id/comments`

| 方法 | 路径 | 权限 |
|---|---|---|
| GET | `/orgs/:orgId/tickets/:id/comments` | 成员（`viewer` 不可见 `isInternal` 条目） |
| POST | `/orgs/:orgId/tickets/:id/comments` | admin / agent |

```jsonc
// 请求
{ "body": "已经定位到问题，正在修", "isInternal": true }
```

`isInternal` 的裁剪在服务端完成。前端不传该参数不代表可以是内部备注，权限不足时接口直接过滤掉。

---

## 附件 `/orgs/:orgId/attachments`

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/orgs/:orgId/attachments` | `multipart/form-data`，字段 `file`、可选 `ticketId` / `commentId` |
| GET | `/orgs/:orgId/attachments/:id/download` | 返回 302 到带签名的临时地址，或直接流式返回 |

上传前服务端校验：`size <= UPLOAD_MAX_BYTES`、MIME 白名单（图片、PDF、文本、Office 文档）、文件名只作文本展示。响应返回 `id` 与 `url`，前端用它挂到工单或评论上。

---

## 知识库 `/orgs/:orgId/ai`

> 状态注记（D22）：在线的文章 CRUD、异步索引任务（`POST /kb/articles/:id/index` + `202 Job`）**没有实现**。当前语料直接用脚本灌仓库里的 `docs/`（`pnpm kb:ingest`），写操作只开了一个 admin 灌库接口。设计稿里的那套文章管理留到以后再说，接口契约以本表为准。

| 方法 | 路径 | 权限 | 限流 |
|---|---|---|---|
| POST | `/ai/search` | 成员 | 30 / 分钟 |
| GET | `/ai/kb/stats` | 成员 | 默认 |
| POST | `/ai/kb/ingest` | owner / admin | 2 / 分钟 |

`POST /ai/search`

```jsonc
// 请求（字段都可省）
{ "question": "创建工单要不要带幂等键", "topK": 5, "minScore": 0.5, "rerank": true }
// 响应
{
  "data": {
    "question": "创建工单要不要带幂等键",
    "model": "text-embedding-v4",
    "hits": [
      {
        "chunkId": "uuid",
        "articleId": "uuid",
        "title": "SQL 基础与查询规范",
        "sourcePath": "docs/sql-basics.md",
        "seq": 97,
        "content": "〔SQL 基础与查询规范 / 十三、迁移 / 迁移没有自动回滚〕Prisma 只往前走……",
        "score": 0.935,
        "vectorScore": 0.712
      }
    ],
    "reranked": true,
    "candidates": 20,
    "tokens": 12,
    "rerankTokens": 1632,
    "ms": 382
  }
}
```

检索是两段式：先按余弦距离召回 `RERANK_CANDIDATES`（默认 20）条候选，再由精排模型重排取 `topK`。

- `score`：**最终排序分数**。走了精排就是精排相关度（0.74 以上算能回答，0.5 以下基本无关）；`reranked=false` 时是 `1 - 余弦距离`，1 表示完全同向。**两个尺度不能混用。**
- `vectorScore`：向量阶段的余弦分，排查「为什么这条排第一」时对照看。
- `reranked`：本次是否真的过了精排。没配 key、超时、上游 5xx 都会自动降级为纯向量排序，**不返回错误**。
- `minScore` 不传则按实际走的路径选默认：精排 0.5 / 向量 0.4。

**`minScore` 不是可选项**：向量检索只会「取最近的 K 个」，不设门槛时问「鸡蛋炒面」也能返回 5 条 0.2x 的垃圾。低于门槛的段落直接丢弃，所以 `hits` 可以是空数组——这是一个正常结果，不是错误。

`rerank: false` 可单次绕过精排，用于现场对比「加与不加」的差别。

未配置 `EMBED_API_KEY` 时返回 `503`，而不是发一个必然 401 的请求。精排的 key 留空时复用 `EMBED_API_KEY`。

`GET /ai/kb/stats` → `{ articles, chunks, embedded, lastIndexedAt }`。`embedded < chunks` 说明灌库中途失败过，重跑脚本即可（幂等）。

`POST /ai/kb/ingest`

```jsonc
{
  "documents": [{ "path": "docs/rag.md", "title": "知识库与 RAG", "content": "# ..." }],
  "status": "published"
}
```

按 `path` 幂等：内容没变整篇跳过（不重复花 embedding 费用），变了则重建该篇的块并重新向量化。单篇上限 20 万字符、单批 40 篇 / 合计 100 万字符（中文约 3MB），**HTTP 请求体上限 4MB**；超了要自己分批。仓库里的 `apps/api/scripts/ingest-docs.ts` 调的就是这套逻辑，加 `--remote` 可以直接灌线上（生产镜像里没有 tsx）。

---

## 对话与 Agent `/orgs/:orgId/ai`

| 方法 | 路径 | 权限 | 限流 | 响应 |
|---|---|---|---|---|
| POST | `/ai/chat` | owner / admin / agent | 10 / 分钟 | `text/event-stream` |
| POST | `/ai/agent` | owner / admin / agent | 5 / 分钟 | `text/event-stream` |
| GET | `/ai/tools` | 成员 | 默认 | JSON |

> 状态注记（D20/D21）：设计稿里的 `/ai/classify`（给工单打分类）与 `/ai/suggest`（写回复建议）**没有实现**。v1 先做了「能聊」和「能查库」两件事，其余等真有需求再说。

`POST /ai/chat` 与 `POST /ai/agent` 请求体相同：

```jsonc
{
  "messages": [
    { "role": "system", "content": "你是工单系统的助手" },
    { "role": "user", "content": "这周新增了多少工单" }
  ],
  "model": "deepseek-flash",  // 可选，白名单内
  "temperature": 0.3,         // 可选，0–2
  "maxTokens": 1024,          // 可选，上限 4096
  "maxRounds": 3              // 仅 agent，1–8，默认 5
}
```

`messages` 只允许 `system|user|assistant`，最多 24 条、单条 8000 字。`tool` 角色由服务端内部拼装，客户端传了会 400——伪造的 `tool_call_id` 对不上，上游必然拒绝。

响应是 SSE，但**帧名不是 `event:`**，而是每帧一行 `data: {...}` 的 JSON，靠 `type` 字段区分：

```
data: {"type":"thinking","text":"先查一下本周工单"}

data: {"type":"tool_call","round":1,"id":"call_1","name":"ticket_stats","args":{"metric":"new_tickets","days":7}}

data: {"type":"tool_result","round":1,"id":"call_1","name":"ticket_stats","ok":true,"ms":25,"preview":"count=12"}

data: {"type":"delta","text":"本周新增"}

data: {"type":"done","runId":"uuid","model":"deepseek-flash","promptTokens":1200,"completionTokens":180,"cacheHitTokens":0,"costMicros":1788,"latencyMs":3587,"rounds":2}
```

| 帧 | 说明 |
|---|---|
| `thinking` | 模型的推理内容（部分模型才有）。前端显示成灰字，不混进正文 |
| `delta` | 正文增量，直接 append |
| `tool_call` | 模型决定调白名单工具。`args` 已解析成功；解析失败不发这帧 |
| `tool_result` | 工具执行完。`ok=false` 时 `preview` 是错误原因（错误回填给模型，不让整个请求失败） |
| `done` | 一次请求的总账：token、花费（微元）、耗时、agent 的轮数 |
| `error` | `{ "type":"error","code":"AI_UPSTREAM_TIMEOUT","message":"..." }`，收到即流结束 |

前端断开连接时服务端会中止上游请求，否则继续烧钱。agent 的知识库检索就是普通工具 `search_docs`，一轮里可以并行调多个。

`GET /ai/tools` 返回白名单工具（名称、描述、参数 schema）。工具是**固定查询 + zod 校验**，不接受自由 SQL：拼错一次就能删库，也绕不过 `org_id` 隔离。

对话和检索都会记账：一次请求写一条 `ai_runs`，多轮的 token 相加。3 轮 agent 的 prompt token 约等于单轮的 3 倍——每轮都要重发全量 messages，这是 agent 贵的根本原因。

---

## 健康检查

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/health` | 进程存活，永远返回 200 |
| GET | `/api/v1/health/ready` | 依赖可用（数据库、Redis）。任一不可用返回 503 |

两个分开：`/api/v1/health` 给负载均衡判断是否需要重启进程，`/api/v1/health/ready` 给流量调度判断是否该接请求。混用会导致依赖抖一下就重启整个服务。

探针也挂在 `/api/v1` 下，和后端其他路由保持同一个前缀——Nginx 侧只需要一条 `/api/` 反代规则，不必为探针单独开规则（少一处配置就少一处和生产不一致的可能）。

---

## 未纳入 v1

- 工单导出（CSV / Excel）
- Webhook 与第三方集成
- 邮件通知
- 工单合并与关联
- 自定义字段
