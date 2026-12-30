<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from 'vue'
import { X } from '@lucide/vue'
import { ApiError, toUserMessage } from '@/api/client'
import { issueInvoice, rejectInvoice, type Invoice } from '@/api/invoices'
import CopyText from '@/components/common/CopyText.vue'
import StatusBadge from '@/components/common/StatusBadge.vue'
import { useFeedbackStore } from '@/stores/feedback'
import { invoiceAmount, invoiceDate, invoiceStates } from '@/utils/invoices'

const props = defineProps<{ invoice: Invoice }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
const feedback = useFeedbackStore()
const dialog = useTemplateRef('dialog')
const action = ref<'issue' | 'reject'>('issue')
const invoiceNo = ref('')
const reason = ref('')
const saving = ref(false)
const error = ref('')
const ready = computed(() => props.invoice.status === 'pending' && !saving.value
  && !!(action.value === 'issue' ? invoiceNo.value : reason.value).trim())

async function save() {
  if (!ready.value) return
  saving.value = true
  error.value = ''
  try {
    if (action.value === 'issue') await issueInvoice(props.invoice.id, invoiceNo.value.trim())
    else await rejectInvoice(props.invoice.id, reason.value.trim())
    feedback.notify(action.value === 'issue' ? '已登记发票号码' : '已驳回申请', 'success')
    emit('refresh')
  } catch (cause) {
    const code = cause instanceof ApiError ? (cause.details as { code?: string } | undefined)?.code : undefined
    if (code === 'INVOICE_PROCESSED' || code === 'INVOICE_NOT_FOUND') {
      feedback.notify(toUserMessage(cause), 'warning')
      emit('refresh')
    } else {
      error.value = toUserMessage(cause)
    }
  } finally {
    saving.value = false
  }
}

onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog ref="dialog" class="invoice-dialog" aria-labelledby="invoice-heading" @cancel.prevent="!saving && emit('close')">
    <div class="form-drawer-v2 business-drawer">
      <header class="drawer-header">
        <div>
          <StatusBadge v-bind="invoiceStates[invoice.status]" />
          <h2 id="invoice-heading">开票申请详情</h2>
        </div>
        <button class="icon-button" :disabled="saving" aria-label="关闭详情" @click="emit('close')"><X :size="18" /></button>
      </header>
      <div class="drawer-body">
        <section class="form-section">
          <h3>{{ invoice.titleType === 'company' ? '企业' : '个人' }}开票信息</h3>
          <dl>
            <dt>发票抬头</dt><dd><CopyText :text="invoice.title" /></dd>
            <template v-if="invoice.taxId">
              <dt>纳税人识别号</dt><dd><CopyText :text="invoice.taxId" mono /></dd>
            </template>
            <dt>收票邮箱</dt><dd><CopyText :text="invoice.email" /></dd>
            <dt>申请人</dt><dd>{{ invoice.displayName || invoice.username || invoice.userId }}<span v-if="invoice.displayName">（{{ invoice.username || invoice.userId }}）</span></dd>
            <dt>申请编号</dt><dd><CopyText :text="invoice.id" mono /></dd>
            <dt>申请时间</dt><dd>{{ invoiceDate(invoice.createdAt) }}</dd>
          </dl>
        </section>
        <section class="form-section">
          <h3>包含 {{ invoice.orders.length }} 笔订单 <strong>{{ invoiceAmount(invoice.amountFen) }}</strong></h3>
          <ul>
            <li v-for="order in invoice.orders" :key="order.id">
              <div>
                {{ [order.cardName, order.packageName].filter(Boolean).join(' · ') }}
                <small><CopyText :text="order.orderNo" mono /></small>
              </div>
              <span>{{ invoiceAmount(order.amountFen) }}</span>
            </li>
          </ul>
        </section>
        <section v-if="invoice.status === 'pending'" class="form-section">
          <h3>处理申请</h3>
          <label>
            <span>处理方式</span>
            <select v-model="action" :disabled="saving" @change="error = ''">
              <option value="issue">登记已开票</option>
              <option value="reject">驳回申请</option>
            </select>
          </label>
          <label v-if="action === 'issue'">
            <span>发票号码</span>
            <input v-model="invoiceNo" :disabled="saving" required maxlength="64" autocomplete="off"
              placeholder="请输入已开具的发票号码" />
            <small>请先在开票系统开具发票并手动发送至收票邮箱。登记后仅更新状态和发票号码。</small>
          </label>
          <label v-else>
            <span>驳回原因</span>
            <textarea v-model="reason" :disabled="saving" required rows="3" maxlength="500"
              placeholder="请说明需修改的内容，用户可查看原因并重新申请" />
          </label>
          <p v-if="error" class="drawer-error" role="alert">{{ error }}</p>
        </section>
        <section v-else class="form-section">
          <h3>处理记录</h3>
          <dl>
            <template v-if="invoice.status === 'issued'">
              <dt>发票号码</dt><dd><CopyText :text="invoice.invoiceNo" mono /></dd>
            </template>
            <template v-else>
              <dt>驳回原因</dt><dd>{{ invoice.rejectReason }}</dd>
            </template>
            <dt>处理时间</dt><dd>{{ invoice.processedAt ? invoiceDate(invoice.processedAt) : '—' }}</dd>
          </dl>
        </section>
      </div>
      <footer class="drawer-footer">
        <button class="secondary-button" :disabled="saving" @click="emit('close')">{{ invoice.status === 'pending' ? '取消' : '关闭' }}</button>
        <button v-if="invoice.status === 'pending'" class="primary-button" :class="{ 'danger-button': action === 'reject' }"
          :disabled="!ready" @click="save">
          {{ saving ? '处理中…' : action === 'issue' ? '确认已开票并发送' : '确认驳回' }}
        </button>
      </footer>
    </div>
  </dialog>
</template>

<style scoped>
.invoice-dialog {
  height: 100%;
  max-height: none;
  max-width: 100vw;
  margin: 0 0 0 auto;
  padding: 0;
  border: 0;
  color: var(--text);
  font-size: 14px;
}
.invoice-dialog::backdrop { background: rgb(15 23 42 / 42%); backdrop-filter: blur(2px); }
.drawer-body { grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; }
h3, li { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
h3 { margin: 0; font-size: 15px; }
h3 strong { color: var(--brand); font-size: 18px; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 12px 16px; margin: 16px 0 0; }
dt, small { color: var(--muted); font-weight: 400; }
dd { margin: 0; white-space: pre-wrap; }
ul { padding: 0; margin: 14px 0 0; max-height: 200px; overflow: auto; }
li { border-top: 1px solid var(--border); padding: 12px 0; }
li > div, input, textarea { min-width: 0; }
li > span { font-variant-numeric: tabular-nums; white-space: nowrap; }
small { display: block; font-size: 12px; line-height: 1.6; }
.drawer-error { margin-top: 14px; }
:deep(.cell-copy-text) { white-space: normal; }
:deep(.cell-copy-btn) { opacity: 1; }
@media (max-width: 520px) {
  .form-section { padding: 14px; }
  dl { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  dd { margin-bottom: 8px; }
}
</style>
