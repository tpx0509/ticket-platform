<script setup lang="ts">
import { Back, Delete, Promotion, VideoPause } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { computed, nextTick, ref } from 'vue'
import { useRouter } from 'vue-router'

import { streamChat, type ChatFrame, type ChatMessage } from '@/api/ai'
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

interface Bubble {
  role: 'user' | 'assistant'
  content: string
  /** 思考模式下的推理过程，展示时折叠起来 */
  thinking: string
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

  // 历史在「压入新的 user 消息之前」取，避免把这一轮重复带进去
  const history: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...bubbles.value
      .filter((item) => item.content)
      .map((item) => ({ role: item.role, content: item.content }) as ChatMessage),
  ]
  history.push({ role: 'user', content: text })

  bubbles.value.push({ role: 'user', content: text, thinking: '' })
  const reply: Bubble = { role: 'assistant', content: '', thinking: '', pending: true }
  bubbles.value.push(reply)
  input.value = ''
  sending.value = true
  controller = new AbortController()

  try {
    for await (const frame of streamChat(
      currentOrg.id,
      history,
      { model: model.value, temperature: temperature.value, maxTokens: maxTokens.value },
      controller.signal,
    )) {
      if (frame.type === 'delta') {
        reply.content += frame.text
        scrollToBottom()
      } else if (frame.type === 'thinking') {
        reply.thinking += frame.text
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
            {{ currentOrg.name }} · system 提示词固定，每轮都会把历史按 user / assistant 角色重新发一遍
          </p>
        </div>
      </div>
      <div class="head-right">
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
      <el-empty v-if="!bubbles.length" description="问点什么试试。比如：把「打印机连不上」写成一个工单标题和描述" />

      <div v-for="(item, index) in bubbles" :key="index" class="row" :class="item.role">
        <div class="avatar">{{ item.role === 'user' ? '我' : 'AI' }}</div>
        <div class="bubble">
          <details v-if="item.thinking" class="thinking">
            <summary>思考过程（{{ item.thinking.length }} 字）</summary>
            <p>{{ item.thinking }}</p>
          </details>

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
            耗时 {{ lastStats.latencyMs }}ms · 输入 {{ lastStats.promptTokens }}（缓存命中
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
