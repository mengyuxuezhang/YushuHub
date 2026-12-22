<script setup lang="ts">
import { Smartphone } from "@lucide/vue";
defineProps<{ enabled: boolean; saving: boolean; disabled: boolean; projectId?: string }>();
defineEmits<{ toggle: [] }>();
</script>

<template>
  <section class="panel-card relay-panel" aria-labelledby="relay-label">
    <div class="relay-detail">
      <h2 id="relay-label"><Smartphone :size="18" aria-hidden="true" />手机远程协作</h2>
      <p id="relay-description">允许手机连接电脑，继续桌面对话或新建会话。两端须使用同一品牌和同一账号。</p>
      <p>适用范围为{{ projectId ? '项目 ' + projectId : '本站所有品牌' }}。关闭后立即暂停配对和远程操作，已绑定的设备会保留。</p>
    </div>
    <div class="relay-action">
      <span aria-live="polite">{{ saving ? '保存中…' : enabled ? '已开启' : '已关闭' }}</span>
      <button type="button" role="switch" :aria-checked="enabled" aria-labelledby="relay-label"
        aria-describedby="relay-description" :disabled="disabled || saving" @click="$emit('toggle')"></button>
    </div>
  </section>
</template>

<style scoped>
.relay-panel, .relay-action, h2 { display: flex; align-items: center; gap: 10px; }
.relay-panel { margin-top: 14px; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.relay-detail { flex: 1 1 320px; min-width: 0; overflow-wrap: anywhere; }
h2 { margin: 0 0 8px; font-size: 16px; gap: 7px; }
p { color: var(--muted); margin: 3px 0 0; font-size: 13px; line-height: 1.6; }
.relay-action { font-size: 13px; white-space: nowrap; }
button { display: flex; align-items: center; width: 44px; height: 24px; padding: 3px; border: 0; border-radius: 16px; background: #8995a7; cursor: pointer; }
button::after { content: ""; width: 18px; height: 18px; border-radius: 50%; background: white; box-shadow: 0 1px 3px #0002; }
button[aria-checked="true"] { justify-content: flex-end; background: var(--brand, #2563eb); }
button:focus-visible { outline: 2px solid var(--brand, #2563eb); outline-offset: 3px; }
button:disabled { opacity: .6; cursor: wait; }
</style>
