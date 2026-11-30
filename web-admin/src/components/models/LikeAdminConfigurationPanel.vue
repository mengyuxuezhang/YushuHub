<script setup lang="ts">
import { reactive, ref } from 'vue'
import { getLikeAdminConfiguration, saveLikeAdminConfiguration } from '@/api/model-service'

const state = reactive({ enabled: false, configured: false, clone: 0, speech: 0, avatar: 0 })
const keyInput = ref('')
const opened = ref(false)
const loaded = ref(false)
const busy = ref(false)
const message = ref('')
async function load() {
  if (busy.value) return
  busy.value = true
  message.value = ''
  try {
    Object.assign(state, await getLikeAdminConfiguration())
    loaded.value = true
  } catch {
    message.value = '无法读取配置，请确认模型 Key 和定价管理权限。'
  } finally { busy.value = false }
}
function toggle() {
  opened.value = !opened.value
  if (opened.value && !loaded.value) void load()
}
async function save() {
  if (!loaded.value || busy.value) return
  busy.value = true
  message.value = ''
  try {
    Object.assign(state, await saveLikeAdminConfiguration({
      enabled: state.enabled, clone: state.clone, speech: state.speech, avatar: state.avatar,
      ...(keyInput.value.trim() ? { key: keyInput.value.trim() } : {}),
    }))
    keyInput.value = ''
    message.value = 'LikeAdmin 配置已保存。'
  } catch {
    message.value = '保存失败，请核对 Key、积分售价和管理权限。'
  } finally { busy.value = false }
}
</script>

<template>
  <section class="panel-card likeadmin-configuration">
    <header>
      <div><h2>LikeAdmin <small>系统内置</small></h2><p>同一把 Key 用于音色克隆、配音和数字人生成。轮换 Key 时请使用原 LikeAdmin 账户。</p></div>
      <button type="button" class="secondary-button" :aria-expanded="opened" @click="toggle">{{ opened ? '收起' : '配置' }}</button>
    </header>
    <form v-if="opened && loaded" @submit.prevent="save">
      <label>供应商 Key<input v-model="keyInput" type="password" autocomplete="new-password" :placeholder="state.configured ? '已配置，留空保留当前 Key' : '输入 LikeAdmin API Key'" /></label>
      <label>音色克隆 · 积分/次<input v-model.number="state.clone" type="number" required min="0" max="1000000" step="0.000001" /></label>
      <label>语音合成 · 积分/次<input v-model.number="state.speech" type="number" required min="0" max="1000000" step="0.000001" /></label>
      <label>数字人生成 · 积分/次<input v-model.number="state.avatar" type="number" required min="0" max="1000000" step="0.000001" /></label>
      <label class="likeadmin-enable"><input v-model="state.enabled" type="checkbox" /> 启用 LikeAdmin</label>
      <button type="submit" class="primary-button" :disabled="busy">保存</button>
    </form>
    <p v-if="opened && message" role="status">{{ message }}</p>
    <button v-if="opened && !loaded && !busy" type="button" class="secondary-button" @click="load">重试</button>
  </section>
</template>

<style scoped>
.likeadmin-configuration { padding: 16px 20px; }
header { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
h2, p { margin: 0; }
h2 small { font-size: 0.72em; color: var(--color-primary); }
form { display: flex; flex-wrap: wrap; align-items: end; gap: 12px 16px; margin-top: 16px; }
form label { display: grid; gap: 5px; }
form .likeadmin-enable { display: flex; align-items: center; }
form + p { margin-top: 10px; }
</style>
