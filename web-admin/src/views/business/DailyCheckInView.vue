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
    <form v-if="ready" class="check-in-settings" @submit.prevent="save">
      <label class="check-in-toggle"><input v-model="enabled" type="checkbox" role="switch" :disabled="busy"> 开启每日签到</label>
      <label class="check-in-points">每日奖励（积分）
        <input v-model.number="rewardPoints" type="number" min="1" max="10000" step="1" required :disabled="busy">
      </label>
      <p>每个账号每天可领取一次，北京时间 00:00 重置。关闭后客户端隐藏入口，已到账积分仍保留。</p>
      <button class="primary-button" type="submit" :disabled="busy">{{ busy ? '保存中…' : '保存设置' }}</button>
      <p v-if="notice" role="status">{{ notice }}</p>
    </form>
    <p v-else-if="busy">正在读取签到设置…</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <button v-if="error && !ready" class="secondary-button" type="button" @click="load">重新加载</button>
  </section>
</template>

<style scoped>
.check-in-settings { display: grid; justify-items: start; gap: 16px; margin-block: 18px; }
.check-in-toggle { display: flex; align-items: center; gap: 8px; }
.check-in-points { display: grid; gap: 6px; }
.check-in-points input { width: 12rem; }
.check-in-settings p { margin: 0; }
</style>
