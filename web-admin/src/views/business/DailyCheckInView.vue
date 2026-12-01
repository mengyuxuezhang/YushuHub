<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { getDailyCheckInSettings, saveDailyCheckInSettings } from '@/api/business-operations'

const enabled = ref(false)
const rewardPoints = ref<number | ''>(50)
const ready = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')

async function load() {
  busy.value = true
  error.value = ''
  try {
    const settings = await getDailyCheckInSettings()
    enabled.value = settings.enabled
    rewardPoints.value = settings.rewardPoints
    ready.value = true
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法读取签到设置'
  } finally {
    busy.value = false
  }
}

async function save() {
  if (busy.value || !ready.value || typeof rewardPoints.value !== 'number') return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await saveDailyCheckInSettings({ enabled: enabled.value, rewardPoints: rewardPoints.value })
    notice.value = '签到设置已保存'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法保存签到设置'
  } finally {
    busy.value = false
  }
}
onMounted(load)
</script>

<template>
  <section class="management-page business-page">
    <header class="page-heading">
      <div><h1>每日签到</h1><p>控制本组织用户的每日签到活动和积分奖励。</p></div>
    </header>
    <form v-if="ready" class="panel-card form-section check-in-settings" @submit.prevent="save">
      <label class="switch-row check-in-toggle">
        <span>
          <strong>开启每日签到</strong>
          <small>关闭后客户端隐藏签到入口，已到账积分仍保留。</small>
        </span>
        <input v-model="enabled" type="checkbox" role="switch" :disabled="busy">
      </label>
      <div class="form-grid-v2 check-in-points">
        <label>
          <span>每日奖励（积分）</span>
          <input v-model.number="rewardPoints" type="number" inputmode="numeric" min="1" max="10000" step="1" required
            aria-describedby="check-in-reward-hint" :disabled="busy">
        </label>
      </div>
      <p id="check-in-reward-hint" class="check-in-hint">每个账号每天可领取一次，北京时间 00:00 重置。</p>
      <p v-if="error" class="drawer-error check-in-error" role="alert">{{ error }}</p>
      <div class="check-in-actions">
        <button class="primary-button" type="submit" :disabled="busy">{{ busy ? '保存中…' : '保存设置' }}</button>
        <span v-if="notice" class="status-badge is-success" role="status">{{ notice }}</span>
      </div>
    </form>
    <p v-else-if="busy" class="check-in-hint" role="status">正在读取签到设置…</p>
    <div v-else-if="error" class="check-in-actions">
      <p class="drawer-error" role="alert">{{ error }}</p>
      <button class="secondary-button" type="button" @click="load">重新加载</button>
    </div>
  </section>
</template>

<style scoped>
.check-in-settings {
  box-sizing: border-box;
  width: min(100%, 640px);
}

.check-in-settings > .check-in-toggle {
  margin-top: 0;
}

.check-in-toggle input {
  appearance: none;
  flex: 0 0 auto;
  width: 40px;
  height: 24px;
  margin: 0;
  padding: 3px;
  border: 0;
  border-radius: 999px;
  background: #64748b;
  cursor: pointer;
}

.check-in-toggle input::before {
  display: block;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: white;
  content: '';
}

.check-in-toggle input:checked {
  background: var(--brand);
}

.check-in-toggle input:checked::before {
  transform: translateX(16px);
}

.check-in-toggle input:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 3px;
}

.check-in-toggle input:disabled {
  opacity: .55;
  cursor: wait;
}

.check-in-points {
  grid-template-columns: minmax(0, 220px);
}

.check-in-settings .check-in-hint {
  margin-top: 6px;
}

.check-in-hint {
  color: var(--muted);
  font-size: 12px;
}

.check-in-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 16px;
}

.check-in-settings .check-in-error {
  margin-top: 12px;
  color: #b91c1c;
}

@media (forced-colors: active) {
  .check-in-toggle input {
    appearance: auto;
    width: 20px;
  }

  .check-in-toggle input::before {
    content: none;
  }
}
</style>
