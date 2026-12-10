<script setup lang="ts">
import { Search } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { onMounted, ref } from 'vue'

import { getKbStats, searchKb, type KbHit, type KbStats } from '../api/kb'
import { currentOrg } from '../config'

/**
 * 知识库检索页。
 *
 * 这个页面的作用不是「给一线用」，而是**把 RAG 的中间结果暴露出来**：
 * 它显示的是检索本身命中了什么，而不是模型看完之后说了什么。
 * 调 RAG 的时候 90% 的问题都出在这一步（切块不对、没灌进去、向量模型换了），
 * 只看模型回答永远分不清是「检索没找到」还是「找到了但模型不会用」。
 */
const question = ref('')
const topK = ref(5)
const loading = ref(false)
const hits = ref<KbHit[]>([])
const stats = ref<KbStats | null>(null)
const searched = ref(false)
const lastRun = ref<{ model: string; ms: number; tokens: number } | null>(null)

async function loadStats(): Promise<void> {
  try {
    stats.value = await getKbStats(currentOrg.id)
  } catch (error) {
    ElMessage.error((error as Error).message)
  }
}

async function submit(): Promise<void> {
  const text = question.value.trim()
  if (!text || loading.value) return

  loading.value = true
  try {
    const result = await searchKb(currentOrg.id, text, topK.value)
    hits.value = result.hits
    lastRun.value = { model: result.model, ms: result.ms, tokens: result.tokens }
    searched.value = true
  } catch (error) {
    ElMessage.error((error as Error).message)
  } finally {
    loading.value = false
  }
}

/** 分数只保留三位：再多也没意义，向量相似度不是概率 */
function formatScore(score: number): string {
  return score.toFixed(3)
}

onMounted(loadStats)
</script>

<template>
  <div class="kb-page">
    <div class="page-head">
      <div>
        <h1 class="page-title">知识库</h1>
        <p class="muted sub">
          {{ currentOrg.name }} ·
          语义检索，命中的是段落而不是关键词。AI 助手里的 search_docs 工具查的就是这里。
        </p>
      </div>
      <div v-if="stats" class="stats">
        <el-tag size="small" effect="plain">{{ stats.articles }} 篇文档</el-tag>
        <el-tag size="small" effect="plain">{{ stats.chunks }} 块</el-tag>
        <el-tag
          size="small"
          effect="plain"
          :type="stats.embedded === stats.chunks && stats.chunks > 0 ? 'success' : 'warning'"
        >
          已向量化 {{ stats.embedded }} / {{ stats.chunks }}
        </el-tag>
      </div>
    </div>

    <div class="card search-bar">
      <el-input
        v-model="question"
        placeholder="问一句，比如：打印机连不上怎么排查"
        maxlength="500"
        :disabled="loading"
        @keyup.enter="submit"
      />
      <el-select v-model="topK" class="topk" :disabled="loading">
        <el-option v-for="n in [3, 5, 8, 10]" :key="n" :label="`top ${n}`" :value="n" />
      </el-select>
      <el-button type="primary" :icon="Search" :loading="loading" @click="submit">检索</el-button>
    </div>

    <p v-if="lastRun" class="muted run-meta">
      {{ lastRun.model }} · {{ lastRun.ms }}ms · {{ lastRun.tokens }} tokens ·
      {{ hits.length }} 条命中
    </p>

    <el-empty
      v-if="stats && stats.chunks === 0"
      description="知识库还是空的，先在仓库里执行 pnpm kb:ingest -- --org yunqi"
    />

    <el-empty
      v-else-if="searched && hits.length === 0"
      description="没有足够相关的内容（相关度都低于门槛）。换一种说法，或确认这篇文档已经灌进库里"
    />

    <div v-for="hit in hits" :key="hit.chunkId" class="card hit">
      <div class="hit-head">
        <div class="hit-title">
          <span class="source">{{ hit.sourcePath ?? hit.title }}</span>
          <span class="muted seq">#{{ hit.seq }}</span>
        </div>
        <el-tag
          size="small"
          :type="hit.score > 0.5 ? 'success' : 'info'"
          effect="plain"
          :title="hit.vectorScore === undefined ? '余弦相似度' : '精排相关度'"
        >
          {{ formatScore(hit.score) }}
        </el-tag>
      </div>
      <pre class="hit-body">{{ hit.content }}</pre>
    </div>
  </div>
</template>

<style scoped>
.kb-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.sub {
  margin: 6px 0 0;
  font-size: 13px;
}

.stats {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.search-bar {
  display: flex;
  gap: 10px;
  padding: 14px;
}

.topk {
  width: 110px;
  flex-shrink: 0;
}

.run-meta {
  margin: -4px 0 0;
  font-size: 12px;
}

.hit {
  padding: 14px 16px;
}

.hit-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}

.hit-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.source {
  font-weight: 600;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.seq {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.hit-body {
  margin: 0;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
  color: #3f4650;
  max-height: 260px;
  overflow: auto;
}
</style>
