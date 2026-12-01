<script setup lang="ts">
import { RefreshCw, X } from '@lucide/vue'
import { computed, ref, watch } from 'vue'
import { getBuildLog } from '@/api/delivery-system'
import { toUserMessage } from '@/api/client'
import BuildArtifactLinks from '@/components/delivery/BuildArtifactLinks.vue'
import StatusBadge from '@/components/common/StatusBadge.vue'
import { buildPlatformLabel } from '@/utils/build-records'

const props = defineProps<{ open: boolean; build: any | null; stage: string; percent: number }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
const log = ref('')
const logError = ref('')
const loadingLog = ref(false)
const logText = computed(() => String(log.value || props.build?.error || (loadingLog.value ? '正在读取构建日志…' : '暂无构建日志')).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ''))
let refreshLog: (() => Promise<void>) | undefined

watch(() => props.open ? props.build?.id : null, (id, _previous, onCleanup) => {
  log.value = ''
  logError.value = ''
  loadingLog.value = false
  if (!id) return

  const controller = new AbortController()
  let cursor = ''
  async function load() {
    if (loadingLog.value || controller.signal.aborted) return
    loadingLog.value = true
    try {
      const update = await getBuildLog(id, cursor, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]))
      if (controller.signal.aborted) return
      cursor = update.cursor
      log.value = update.reset ? update.text : (log.value + update.text).slice(-update.length)
      logError.value = ''
    } catch (error) {
      if (!controller.signal.aborted) logError.value = toUserMessage(error)
    } finally {
      if (!controller.signal.aborted) loadingLog.value = false
    }
  }

  refreshLog = load
  void load()
  const timer = window.setInterval(() => { if (!document.hidden) void load() }, 5000)
  onCleanup(() => {
    controller.abort()
    window.clearInterval(timer)
    refreshLog = undefined
  })
}, { immediate: true })

function refresh() {
  void refreshLog?.()
  emit('refresh')
}
</script>

<template>
  <div v-if="open && build" class="drawer-backdrop-v2" @click.self="$emit('close')"><aside class="build-log-drawer-v2" role="dialog" aria-label="构建日志">
    <header><div><span class="eyebrow">Build activity</span><h2>构建日志</h2><p>{{ build.projectName || build.projectId }} · {{ buildPlatformLabel(build) }} · {{ build.version ? `v${build.version}` : '等待分配版本' }}</p></div><button class="icon-button" @click="$emit('close')"><X :size="18" /></button></header>
    <section class="build-log-summary"><div><StatusBadge :status="build.status" /><strong>{{ stage }}</strong><span>{{ percent }}%</span></div><div class="build-progress"><i :style="{ width: `${percent}%` }"></i></div><small>{{ new Date(build.updatedAt || build.createdAt).toLocaleString('zh-CN') }} · {{ build.delegatedToCenter ? '官方构建中心' : '本地 Worker' }}</small></section>
    <div class="build-log-toolbar"><span>任务 ID：<code>{{ build.id }}</code></span><div><button class="secondary-button" :disabled="loadingLog" @click="refresh"><RefreshCw :size="15" />刷新</button></div></div>
    <BuildArtifactLinks v-if="build.status === 'succeeded'" :build="build" />
    <div v-if="logError" class="build-error-panel" role="status"><strong>日志读取失败</strong><p>{{ logError }}</p></div>
    <pre>{{ logText }}</pre>
    <div v-if="build.error" class="build-error-panel"><strong>错误摘要</strong><p>{{ build.error }}</p></div>
  </aside></div>
</template>
