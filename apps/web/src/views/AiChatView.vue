<script setup lang="ts">
import { Back, Delete, Promotion, VideoPause } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { computed, nextTick, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'

import { streamAgent, streamChat, type ChatFrame, type ChatMessage } from '@/api/ai'
import { currentOrg } from '@/config'

const router = useRouter()

/**
 * system 提示词固定在代码里，不让用户改。
 * 它的作用是「设定身份和边界」，每次请求都放在 messages 的第一条 ——
 * 这就是 messages 的三种角色里唯一不需要用户输入的那个。
 */
const SYSTEM_PROMPT =
  '你是云启科技工单系统的助手，回答简洁直接，优先给结论再给理由。' +
  '你只能看到当前对话里的内容，看不到数据库；需要具体工单数据时，明确说明你需要用户提供。'

/**
 * agent 模式的提示词：告诉它有工具、什么时候用、以及最重要的 —— 不许编数字。
 * 这几句话不是装饰：工具描述决定「能不能调对」，这条系统提示决定「会不会偷懒不调」。
 */
const AGENT_PROMPT =
  '你是云启科技工单系统的数据助手。' +
  '凡是涉及数量、统计、具体工单的问题，必须先调用工具查询，禁止凭猜测给出数字；' +
  '凡是涉及内部流程、处理办法、SOP 的问题，必须先调用 search_docs 查知识库，并在回答里写出来源文件；' +
  '工具返回什么就说什么，查不到就如实说查不到。回答简洁，先给结论。'

interface ToolStep {
  round: number
  name: string
  /** 调用参数，展示成一行 JSON */
  args?: string
  /** 结果摘要，调用执行完才有 */
  result?: string
  ok?: boolean
  ms?: number
  /** 还没有结果 = 正在跑 */
  running: boolean
}

interface Bubble {
  role: 'user' | 'assistant'
  content: string
  /** 思考模式下的推理过程，展示时折叠起来 */
  thinking: string
  /** agent 模式的工具调用轨迹，按发生顺序排 */
  steps: ToolStep[]
  pending?: boolean
  error?: string
}

const bubbles = ref<Bubble[]>([])
const input = ref('')
const sending = ref(false)
const listEl = ref<HTMLElement | null>(null)

const model = ref('deepseek-flash')
const temperature = ref(0.7)
const maxTokens = ref(512)
/** 开了就是 agent：模型可以调工具查库；关着就是纯对话 */
const agentMode = ref(true)

const lastStats = ref<Extract<ChatFrame, { type: 'done' }> | null>(null)
const totalCostMicros = ref(0)

let controller: AbortController | null = null

const cny = (micros: number): string => `¥${(micros / 1_000_000).toFixed(6)}`

/** 单次成本 × 1000：把「一次四分钱」换算成「一天多少钱」，面试里问的就是这个 */
const dailyCost = computed(() =>
  lastStats.value ? cny(lastStats.value.costMicros * 1000) : '—',
)

/**
 * 滚动到底部。流式输出时每次 delta 都调一次会触发大量布局计算，
 * 用 rAF 合并到每帧一次，肉眼无差别但省掉一堆无谓的重排。
 */
let scheduled = false
function scrollToBottom(): void {
  if (scheduled) return
  scheduled = true
  requestAnimationFrame(() => {
    scheduled = false
    const el = listEl.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

async function send(): Promise<void> {
  const text = input.value.trim()
  if (!text || sending.value) return
  if (!currentOrg.id) {
    ElMessage.warning('你还没有加入任何组织，先去建一张工单吧')
    return
  }

  const useAgent = agentMode.value

  // 历史在「压入新的 user 消息之前」取，避免把这一轮重复带进去
  // system 按模式二选一：普通模式说「看不到数据库」，agent 模式必须反过来
  // 要求「先查工具」。要是 agent 模式还带着前者，模型会明明手里有工具却
  // 回你「我看不到数据」，或者干脆编数字 —— 两种都是最坏的答案。
  const history: ChatMessage[] = [
    { role: 'system', content: useAgent ? AGENT_PROMPT : SYSTEM_PROMPT },
    ...bubbles.value
      .filter((item) => item.content)
      .map((item) => ({ role: item.role, content: item.content }) as ChatMessage),
  ]
  history.push({ role: 'user', content: text })

  bubbles.value.push({ role: 'user', content: text, thinking: '', steps: [] })
  // 必须用 reactive 造这一条：push 进 ref 数组的「原始对象」会被代理包一层，
  // 但 push 之后我们手里这个变量仍指向原始对象，改它等于改 target、绕过 proxy，
  // 依赖收集不到 → 流式 delta 一个个到达，页面一次都不重渲染，
  // 直到 finally 里 sending.value=false 才整体刷出来，表现就是「一下子全蹦出来」。
  const reply = reactive<Bubble>({
    role: 'assistant',
    content: '',
    thinking: '',
    steps: [],
    pending: true,
  })
  bubbles.value.push(reply)
  input.value = ''
  sending.value = true
  controller = new AbortController()

  const frames = useAgent
    ? streamAgent(
        currentOrg.id,
        history,
        { model: model.value, temperature: temperature.value, maxTokens: maxTokens.value },
        controller.signal,
      )
    : streamChat(
        currentOrg.id,
        history,
        { model: model.value, temperature: temperature.value, maxTokens: maxTokens.value },
        controller.signal,
      )

  try {
    for await (const frame of frames) {
      if (frame.type === 'delta') {
        reply.content += frame.text
        scrollToBottom()
      } else if (frame.type === 'thinking') {
        reply.thinking += frame.text
        scrollToBottom()
      } else if (frame.type === 'tool_call') {
        reply.steps.push({
          round: frame.round,
          name: frame.name,
          args: JSON.stringify(frame.args),
          running: true,
        })
        scrollToBottom()
      } else if (frame.type === 'tool_result') {
        // 用 id 对不上（前端没存 id），按「同名且还在跑」找最近一个：
        // 并行调用时同一轮可能有多个同名工具，倒序找最近的才安全
        const step = [...reply.steps].reverse().find((s) => s.running && s.name === frame.name)
        if (step) {
          step.running = false
          step.ok = frame.ok
          step.ms = frame.ms
          step.result = frame.preview
        }
        scrollToBottom()
      } else if (frame.type === 'done') {
        lastStats.value = frame
        totalCostMicros.value += frame.costMicros
      } else {
        reply.error = frame.message
      }
    }
  } catch (error) {
    // 主动停止会走到这里（AbortError），不是故障，不该弹红条
    if (controller?.signal.aborted) {
      reply.error = reply.content ? '已停止生成' : '已取消'
    } else {
      reply.error = error instanceof Error ? error.message : '请求失败'
    }
  } finally {
    reply.pending = false
    sending.value = false
    controller = null
    scrollToBottom()
  }
}

function stop(): void {
  controller?.abort()
}

function reset(): void {
  if (sending.value) stop()
  bubbles.value = []
  lastStats.value = null
  totalCostMicros.value = 0
}

/** Ctrl/⌘ + Enter 发送，单按 Enter 换行 —— 长问题经常要分行写 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    void send()
  }
}

nextTick(scrollToBottom)
</script>

<template>
  <div class="chat-page">
    <div class="page-head">
      <div class="head-left">
        <el-button :icon="Back" text @click="router.push({ name: 'tickets' })">返回工单</el-button>
        <div>
          <h1 class="page-title">AI 助手</h1>
          <p class="muted sub">
            {{ currentOrg.name }} ·
            {{ agentMode ? '查库模式：模型会调用服务端白名单工具，查不到就说查不到' : '纯对话：模型看不到任何数据' }}
          </p>
        </div>
      </div>
      <div class="head-right">
        <div class="knob">
          <span class="knob-label">查库模式</span>
          <el-switch v-model="agentMode" size="small" :disabled="sending" />
        </div>
        <el-select v-model="model" size="small" class="sel-model">
          <el-option label="deepseek-flash（便宜）" value="deepseek-flash" />
          <el-option label="deepseek-v4-pro（更强）" value="deepseek-v4-pro" />
        </el-select>
        <div class="knob">
          <span class="knob-label">temperature {{ temperature.toFixed(1) }}</span>
          <el-slider v-model="temperature" :min="0" :max="1.5" :step="0.1" size="small" class="slider" />
        </div>
        <div class="knob">
          <span class="knob-label">max_tokens</span>
          <el-input-number v-model="maxTokens" :min="64" :max="4096" :step="128" size="small" controls-position="right" class="num-input" />
        </div>
        <el-button :icon="Delete" size="small" text @click="reset">清空</el-button>
      </div>
    </div>

    <div ref="listEl" class="card message-list">
      <el-empty
        v-if="!bubbles.length"
        :description="
          agentMode
            ? '试试：上周新增了多少工单？现在还有多少张没关闭？'
            : '问点什么试试。比如：把「打印机连不上」写成一个工单标题和描述'
        "
      />

      <div v-for="(item, index) in bubbles" :key="index" class="row" :class="item.role">
        <div class="avatar">{{ item.role === 'user' ? '我' : 'AI' }}</div>
        <div class="bubble">
          <details v-if="item.thinking" class="thinking">
            <summary>思考过程（{{ item.thinking.length }} 字）</summary>
            <p>{{ item.thinking }}</p>
          </details>

          <div v-if="item.steps.length" class="steps">
            <div v-for="(step, si) in item.steps" :key="si" class="step" :class="{ failed: step.ok === false }">
              <span class="step-round">R{{ step.round }}</span>
              <code class="step-name">{{ step.name }}</code>
              <span v-if="step.args" class="step-args">{{ step.args }}</span>
              <span v-if="step.running" class="step-state muted">执行中…</span>
              <span v-else class="step-state" :class="step.ok ? 'ok' : 'bad'">
                {{ step.ok ? '✓' : '✗' }} {{ step.ms }}ms
              </span>
              <div v-if="step.result && !step.running" class="step-result">{{ step.result }}</div>
            </div>
          </div>

          <p v-if="item.content" class="content">{{ item.content }}</p>
          <p v-else-if="item.pending" class="content typing">正在生成<span class="dots">…</span></p>

          <p v-if="item.error" class="error">{{ item.error }}</p>
        </div>
      </div>
    </div>

    <div class="card composer">
      <el-input
        v-model="input"
        type="textarea"
        :rows="3"
        resize="none"
        maxlength="2000"
        show-word-limit
        placeholder="Ctrl / ⌘ + Enter 发送，单按回车换行"
        :disabled="sending"
        @keydown="onKeydown"
      />
      <div class="composer-actions">
        <div class="stats muted">
          <template v-if="lastStats">
            耗时 {{ lastStats.latencyMs }}ms<template v-if="lastStats.rounds"> · {{ lastStats.rounds }} 轮</template>
            · 输入 {{ lastStats.promptTokens }}（缓存命中
            {{ lastStats.cacheHitTokens }}）· 输出 {{ lastStats.completionTokens }} tokens ·
            本次 {{ cny(lastStats.costMicros) }} · 累计 {{ cny(totalCostMicros) }}
            <br />
            按每天 1000 次估算：<b>{{ dailyCost }}</b> / 天
          </template>
          <template v-else>还没产生费用。每轮结束这里会显示 token 用量和折算金额。</template>
        </div>
        <div class="buttons">
          <el-button v-if="sending" :icon="VideoPause" @click="stop">停止</el-button>
          <el-button v-else type="primary" :icon="Promotion" :disabled="!input.trim()" @click="send">
            发送
          </el-button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.chat-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100vh;
  padding: 20px 24px;
  max-width: 1080px;
  margin: 0 auto;
}

.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.head-left {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.sub {
  margin: 4px 0 0;
  font-size: 12px;
}

.head-right {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}

.sel-model {
  width: 190px;
}

.knob {
  display: flex;
  align-items: center;
  gap: 8px;
}

.knob-label {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
}

.slider {
  width: 110px;
}

.num-input {
  width: 110px;
}

.message-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.row {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}

.row.user {
  flex-direction: row-reverse;
}

.avatar {
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 12px;
  font-weight: 600;
  color: #fff;
  background: #94a3b8;
}

.row.user .avatar {
  background: var(--el-color-primary);
}

.bubble {
  max-width: 78%;
  padding: 10px 12px;
  border-radius: 10px;
  background: #f1f5f9;
  font-size: 14px;
  line-height: 1.65;
}

.row.user .bubble {
  background: #e8f0fe;
}

.content {
  margin: 0;
  /* 保留换行和缩进：模型的回答里常有列表和代码块 */
  white-space: pre-wrap;
  word-break: break-word;
}

.typing {
  color: var(--el-text-color-secondary);
}

.dots {
  animation: blink 1.2s steps(4, end) infinite;
}

@keyframes blink {
  0%,
  100% {
    opacity: 0.2;
  }
  50% {
    opacity: 1;
  }
}

.thinking {
  margin: 0 0 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.thinking summary {
  cursor: pointer;
  user-select: none;
}

.thinking p {
  margin: 6px 0 0;
  padding-left: 8px;
  border-left: 2px solid var(--app-border);
  white-space: pre-wrap;
}

/* 工具调用轨迹：每一行 = 一次「模型要调 → 执行完」。
   agent 的可解释性全在这几条里，用户能看见它到底查了什么。 */
.steps {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0 0 10px;
}

.step {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--el-fill-color-lighter);
  font-size: 12px;
  line-height: 1.6;
}

.step.failed {
  background: var(--el-color-danger-light-9);
}

.step-round {
  padding: 0 4px;
  border-radius: 3px;
  background: var(--el-fill-color-dark);
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.step-name {
  font-weight: 600;
  color: var(--el-color-primary);
}

.step-args {
  color: var(--el-text-color-secondary);
  word-break: break-all;
}

.step-state.ok {
  color: var(--el-color-success);
}

.step-state.bad {
  color: var(--el-color-danger);
}

.step-result {
  flex-basis: 100%;
  margin-top: 2px;
  padding-left: 8px;
  border-left: 2px solid var(--app-border);
  color: var(--el-text-color-secondary);
  font-family: var(--el-font-family-mono, monospace);
  font-size: 11px;
  word-break: break-all;
}

.error {
  margin: 6px 0 0;
  color: var(--el-color-danger);
  font-size: 13px;
}

.composer {
  padding: 12px;
}

.composer-actions {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  margin-top: 10px;
}

.stats {
  font-size: 12px;
  line-height: 1.7;
}

.buttons {
  flex: none;
}
</style>
