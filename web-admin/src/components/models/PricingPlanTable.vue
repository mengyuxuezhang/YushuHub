<script setup lang="ts">
import { CircleDollarSign, Pencil, Trash2 } from '@lucide/vue'
import StatusBadge from '@/components/common/StatusBadge.vue'
import { meterLabels, unitLabel } from '@/utils/pricing-labels'
import type { PricingPlan } from '@/types/pricing-center'

defineProps<{ plans: PricingPlan[]; loading: boolean; filteredByProvider: boolean }>()
const emit = defineEmits<{ edit: [plan: PricingPlan]; toggle: [plan: PricingPlan]; remove: [plan: PricingPlan] }>()

function formatConsumptionMultiplier(value: number) {
  return (Number.isFinite(value) && value >= 0 ? value : 1).toFixed(2)
}
</script>

<template>
  <div class="table-panel panel-card">
    <div v-if="loading && !plans.length" class="table-loading">正在加载计费方案…</div>
    <div v-else-if="!plans.length" class="empty-state">
      <CircleDollarSign :size="36" />
      <h2>{{ filteredByProvider ? '该服务商暂无计费方案' : '暂无计费方案' }}</h2>
      <p>先为模型配置明确的任务能力，再创建由多个计费项组成的方案。</p>
    </div>
    <div v-else class="data-table-scroll">
      <table class="data-table">
        <thead><tr><th>模型与任务</th><th>消费倍率</th><th>计费项</th><th>状态</th><th>更新时间</th><th class="action-column">操作</th></tr></thead>
        <tbody>
          <tr v-for="plan in plans" :key="plan.id">
            <td>
              <div class="entity-cell">
                <span class="entity-avatar"><CircleDollarSign :size="18" /></span>
                <div>
                  <strong>{{ plan.displayName }}</strong>
                  <span>{{ plan.providerName }} · {{ plan.taskType }}</span>
                  <small>{{ plan.modelId }}</small>
                  <span v-if="plan.isProtected" class="soft-tag system-tag">系统内置 · 可编辑不可删除</span>
                </div>
              </div>
            </td>
            <td>{{ formatConsumptionMultiplier(plan.consumptionMultiplier) }}×</td>
            <td>
              <div class="component-summary">
                <span v-for="item in plan.components" :key="item.id">{{ meterLabels[item.meter] }} · {{ item.salePoints }} 积分（{{ unitLabel(item) }}）</span>
              </div>
            </td>
            <td><StatusBadge :status="plan.status" /></td>
            <td><span class="date-cell">{{ plan.updatedAt ? new Date(plan.updatedAt).toLocaleString('zh-CN') : '—' }}</span></td>
            <td class="action-column">
              <div class="row-actions">
                <button class="text-button" @click="emit('edit', plan)"><Pencil :size="14" />编辑报价</button>
                <button class="text-button" @click="emit('toggle', plan)">{{ plan.status === 'enabled' ? '停用' : '启用' }}</button>
                <button v-if="!plan.isProtected" class="icon-danger" title="永久删除" @click="emit('remove', plan)"><Trash2 :size="16" /></button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.component-summary { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
.row-actions { display: flex; align-items: center; gap: 5px; }
</style>
