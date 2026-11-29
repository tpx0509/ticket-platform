# AI 对话（D20）

一句话：**浏览器不直连模型，服务端做代理，用 SSE 把 token 一片片推回来。**

这一页要回答三个问题：接口长什么样、流式的数据怎么切、钱是怎么算出来的。

---

## 为什么不让浏览器直接调 DeepSeek

四个理由，任何一条都足以否掉直连：

1. **API Key 会泄露**。前端产物是公开的，key 打进包里等于发到网上，第二天就有人在闲鱼卖。
2. **CORS 挡着**。DeepSeek 不会给第三方域名加 `Access-Control-Allow-Origin`，浏览器直接发不出去。
3. **算不出账**。用量在你自己库里才能按组织统计、限流、做成本归因。
4. **换模型要重新发包**。服务端代理的话，改一个环境变量就切走了。

代价是多一跳网络、多占一点服务端连接，值得。

---

## 接口

```
POST /api/v1/orgs/:orgId/ai/chat
Authorization: Bearer <access_token>
Accept: text/event-stream
Content-Type: application/json

{
  "messages": [
    { "role": "system",    "content": "你是云启科技工单系统的助手……" },
    { "role": "user",      "content": "把「打印机连不上」写成工单标题" }
  ],
  "model": "deepseek-flash",
  "temperature": 0.7,
  "maxTokens": 512
}
```

| 字段 | 说明 |
|---|---|
| `messages` | 1–24 条。**角色只有三种**：`system` 定身份和边界、`user` 是用户输入、`assistant` 是模型历史回答 |
| `model` | `deepseek-flash`（便宜）/ `deepseek-v4-pro`（更强）。不传用服务端默认值 |
| `temperature` | 0–2。0 最稳定（适合抽取、分类），0.7 适合聊天，超过 1.2 开始胡说 |
| `maxTokens` | 输出上限。**只限制输出，不含输入**；设太小会出现「话说一半被切断」 |

响应不是 JSON，而是 SSE 流，每帧形如：

```
data: {"type":"thinking","text":"先判断用户在问什么。"}

data: {"type":"delta","text":"流式"}

data: {"type":"delta","text":"输出"}

data: {"type":"done","runId":"...","model":"deepseek-flash","promptTokens":128,"completionTokens":16,"cacheHitTokens":64,"costMicros":129,"latencyMs":1331}
```

| 帧类型 | 含义 |
|---|---|
| `thinking` | 思考模式的推理过程。**不是答案**，前端折叠展示，不计入正文 |
| `delta` | 正文增量，拼起来才是完整回答 |
| `done` | 结束帧，带 token 用量、费用（微元）、耗时、落库的 `ai_runs.id` |
| `error` | 流中途失败。此时 HTTP 状态码已经是 200，改不了，只能把错误塞进流里 |

**流还没开始时**（比如没配 key、上游 402）返回的是普通 JSON 错误信封，比如：

```json
{ "error": { "code": "AI_UPSTREAM_FAILED", "message": "模型服务返回 402：Insufficient Balance", "requestId": "..." } }
```

所以前端要先看 `Content-Type`：`application/json` 就是错误信封，`text/event-stream` 才是流。

---

## 流式为什么需要自己切帧

三处坑，任何一处写错都会表现为「有时候能用，有时候乱码」：

1. **TCP 分块不按行切**。一个 200 字节的 JSON 被拆成两个包是常态，必须保留半行等到下一块。
2. **`TextDecoder` 要用 streaming 模式**。一个汉字占 3 字节，正好被切断时会解出 `�`。
3. **帧之间是空行**。SSE 规范用 `\n\n` 分隔事件，按单行切会丢帧。

后端（`readSseData`）和前端（`streamChat`）各写了一遍同样的逻辑，因为两边都要解：后端解上游的、前端解我们自己的。

---

## 钱是怎么算的

DeepSeek 官方价（元 / 百万 tokens，2026-11）：

| 模型 | 输入·缓存命中 | 输入·缓存未命中 | 输出 |
|---|---|---|---|
| `deepseek-flash` | 0.04 | 2 | 8 |
| `deepseek-v4-pro` | 0.30 | 9 | 27 |

**空闲时段是高峰价的一半。** 高峰 = 北京时间周一至周五 9:00–12:00、14:00–18:00，其余时间（含周末、节假日）都算空闲。代码里用 UTC 判断（`pricing.ts` 的 `isPeakHour`），不能用本地时区——容器里是 UTC，开发机是 +08，同一个函数会算出两种价格。

### 一个具体的账

假设每天 1000 次调用，平均每次：system 提示词 300 tokens（命中缓存）、历史 + 问题 500 tokens（未命中）、输出 300 tokens。用 `deepseek-flash`，按空闲时段算：

| 项 | 用量 | 单价 | 费用 |
|---|---|---|---|
| 缓存命中输入 | 300k tokens | 0.02 元/M | ¥0.006 |
| 未命中输入 | 500k tokens | 1 元/M | ¥0.50 |
| 输出 | 300k tokens | 4 元/M | ¥1.20 |
| **合计** | | | **¥1.71 / 天 ≈ ¥51 / 月** |

同样条件下换 `deepseek-v4-pro`：0.045 + 2.25 + 4.05 = **¥6.35 / 天 ≈ ¥190 / 月**。差 3.7 倍。

三条能直接拿去面试的结论：

- **输出比输入贵 4 倍**（flash 4 vs 1），所以「让模型少说话」比「少喂资料」更省钱。`max_tokens` 是第一道闸。
- **缓存命中价是未命中的 1/50**。system 提示词、few-shot 示例这些固定前缀一定要放最前面、一字不改，才能命中缓存。
- **错峰能省一半**。批量任务（比如夜里跑分类）挪到空闲时段，账单直接对折。

### 落库的字段

每次调用写一行 `ai_runs`：`kind='ask'`、`model`、`status`、`prompt_tokens`、`completion_tokens`、`cost_micros`、`latency_ms`、`error`。

`cost_micros` 是**整数微元**（1 元 = 1 000 000 微元）。用整数不用浮点：`0.1 + 0.2 ≠ 0.3`，几万次累加后账单会差出几分钱，而这几分钱没法解释。

注意 `ai_runs` 表对 `kind` / `status` 有 check 约束（`classify/suggest/embed/ask`、`success/failed/timeout`），「用户主动停止」在库里记成 `failed` + `error='客户端中断'`。

---

## 限流不是可选项

```
@RateLimit({ limit: 10, windowSec: 60 })
```

10 次/分钟/人。理由很直接：一次 flash 调用几分钱，被人写个循环刷一晚就是几百块。**按 token 计费的外部调用，限流是成本控制，不是防刷。**

同样重要的是断开处理：浏览器关页面 → 服务端 `res.on('close')` → `AbortController.abort()` → 中断上游请求。不中断的话，用户已经走了，你还在为一个没人看的回答付钱。

---

## 验收

1. `pnpm dev` 打开 `/ai`，发一句话，文字应该**一段段蹦出来**，不是等两秒一起出现。
2. 每轮结束后底部显示 `输入 X / 输出 Y tokens · 本次 ¥0.000129 · 按每天 1000 次估算 ¥0.129/天`。
3. `select * from ai_runs order by created_at desc limit 5;` 能看到对应记录。
