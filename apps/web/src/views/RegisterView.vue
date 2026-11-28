<script setup lang="ts">
import { Lock, OfficeBuilding, User } from '@element-plus/icons-vue'
import type { FormInstance, FormRules } from 'element-plus'
import { ElMessage } from 'element-plus'
import { reactive, ref } from 'vue'
import { useRouter } from 'vue-router'

import { ApiError } from '@/api/client'
import { register } from '@/session'

const router = useRouter()

const formRef = ref<FormInstance>()
const loading = ref(false)
const errorText = ref('')
const requestId = ref('')

const form = reactive({
  name: '',
  email: '',
  orgName: '',
  password: '',
  confirm: '',
})

/**
 * 确认密码只在浏览器校验，不进请求体。
 * 后端 schema 是 `.strict()` 的，多传一个字段会直接 400 —— 那是好事，
 * 但别让用户看到这种"技术性"错误。
 */
function validateConfirm(_rule: unknown, value: string, callback: (error?: Error) => void): void {
  if (!value) return callback(new Error('请再输入一次密码'))
  if (value !== form.password) return callback(new Error('两次输入的密码不一致'))
  callback()
}

const rules: FormRules = {
  name: [
    { required: true, message: '请输入名字', trigger: 'blur' },
    { max: 50, message: '名字不超过 50 个字符', trigger: 'blur' },
  ],
  email: [
    { required: true, message: '请输入邮箱', trigger: 'blur' },
    { type: 'email', message: '邮箱格式不对', trigger: 'blur' },
  ],
  // 组织名不填也合法，后端会默认成「{你的名字} 的工作台」
  orgName: [{ max: 50, message: '组织名不超过 50 个字符', trigger: 'blur' }],
  password: [
    { required: true, message: '请输入密码', trigger: 'blur' },
    { min: 8, message: '密码至少 8 位', trigger: 'blur' },
  ],
  confirm: [{ required: true, validator: validateConfirm, trigger: 'blur' }],
}

async function submit(): Promise<void> {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return

  loading.value = true
  errorText.value = ''
  requestId.value = ''

  try {
    await register({
      name: form.name.trim(),
      email: form.email.trim(),
      password: form.password,
      // 空字符串不传给后端：让它走默认组织名，比传个空串再被拒更好
      orgName: form.orgName.trim() || undefined,
    })
    ElMessage.success('注册成功，工作台已创建')
    // 新工作台里还没有工单，进去直接是空列表 + 建单入口
    await router.replace('/tickets')
  } catch (error) {
    if (error instanceof ApiError) {
      errorText.value = error.message
      requestId.value = error.requestId
    } else {
      errorText.value = error instanceof Error ? error.message : '注册失败'
    }
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="register-page">
    <section class="aside">
      <div class="aside-inner">
        <div class="logo">
          <span class="logo-mark">T</span>
          <span>工单台</span>
        </div>
        <h1>注册即拥有一个工作台</h1>
        <p>注册会为你创建一个独立组织，你是这个组织的 owner，数据和其他组织完全隔离。</p>
        <ul>
          <li>组织之间靠数据库行级安全隔离，不靠应用层过滤</li>
          <li>owner 可以建单、评论、上传附件</li>
          <li>以后可以邀请同事加入，按角色分配权限</li>
        </ul>
      </div>
    </section>

    <section class="panel">
      <div class="panel-inner">
        <h2>创建账号</h2>
        <p class="sub">填完就能直接用，不需要邮箱验证</p>

        <el-alert v-if="errorText" type="error" :closable="false" class="error">
          <div>{{ errorText }}</div>
          <div v-if="requestId" class="req-id">requestId: {{ requestId }}</div>
        </el-alert>

        <el-form
          ref="formRef"
          :model="form"
          :rules="rules"
          label-position="top"
          @submit.prevent="submit"
        >
          <el-form-item label="名字" prop="name">
            <el-input v-model="form.name" placeholder="张三" size="large" :prefix-icon="User" />
          </el-form-item>
          <el-form-item label="邮箱" prop="email">
            <el-input
              v-model="form.email"
              placeholder="you@example.com"
              size="large"
              :prefix-icon="User"
            />
          </el-form-item>
          <el-form-item label="组织名称（可选）" prop="orgName">
            <el-input
              v-model="form.orgName"
              :placeholder="`不填则默认「${form.name.trim() || '你的名字'} 的工作台」`"
              size="large"
              :prefix-icon="OfficeBuilding"
            />
          </el-form-item>
          <el-form-item label="密码" prop="password">
            <el-input
              v-model="form.password"
              type="password"
              show-password
              size="large"
              :prefix-icon="Lock"
              placeholder="至少 8 位"
            />
          </el-form-item>
          <el-form-item label="确认密码" prop="confirm">
            <el-input
              v-model="form.confirm"
              type="password"
              show-password
              size="large"
              :prefix-icon="Lock"
              @keyup.enter="submit"
            />
          </el-form-item>
          <el-button type="primary" size="large" class="submit" :loading="loading" @click="submit">
            注册
          </el-button>
        </el-form>

        <div class="switch">
          已有账号？
          <router-link to="/login">去登录</router-link>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.register-page {
  display: grid;
  grid-template-columns: 1.1fr 1fr;
  min-height: 100vh;
  background: #fff;
}

.aside {
  display: grid;
  place-items: center;
  padding: 48px;
  background:
    radial-gradient(1200px 600px at 10% 10%, rgba(37, 99, 235, 0.35), transparent 60%),
    linear-gradient(160deg, #0f172a 0%, #1e293b 100%);
  color: #e2e8f0;
}

.aside-inner {
  max-width: 420px;
}

.logo {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0.5px;
}

.logo-mark {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: #2563eb;
  color: #fff;
  font-weight: 700;
}

.aside h1 {
  margin: 40px 0 12px;
  font-size: 30px;
  line-height: 1.3;
}

.aside p {
  margin: 0 0 24px;
  color: #94a3b8;
  line-height: 1.7;
}

.aside ul {
  margin: 0;
  padding-left: 18px;
  color: #94a3b8;
  line-height: 2;
  font-size: 13px;
}

.panel {
  display: grid;
  place-items: center;
  padding: 48px;
}

.panel-inner {
  width: 100%;
  max-width: 360px;
}

.panel h2 {
  margin: 0 0 6px;
  font-size: 24px;
}

.sub {
  margin: 0 0 24px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.error {
  margin-bottom: 16px;
}

.req-id {
  margin-top: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  opacity: 0.75;
}

.submit {
  width: 100%;
}

.switch {
  margin-top: 20px;
  text-align: center;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.switch a {
  color: var(--el-color-primary);
  text-decoration: none;
}

@media (max-width: 900px) {
  .register-page {
    grid-template-columns: 1fr;
  }
  .aside {
    display: none;
  }
}
</style>
