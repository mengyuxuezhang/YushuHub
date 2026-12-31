<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import { X } from '@lucide/vue'
import { ApiError, toUserMessage } from '@/api/client'
import { issueInvoice, rejectInvoice, resendInvoice, revokeInvoice, type Invoice } from '@/api/invoices'
import CopyText from '@/components/common/CopyText.vue'
import StatusBadge from '@/components/common/StatusBadge.vue'
import { useFeedbackStore } from '@/stores/feedback'
import { invoiceAmount, invoiceDate, invoiceStates, mailStates } from '@/utils/invoices'

const props = defineProps<{ invoice: Invoice }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
const feedback = useFeedbackStore()
const dialog = useTemplateRef('dialog')
const body = useTemplateRef('body')
const revokeReason = useTemplateRef('revokeReason')
const action = ref<'issue' | 'reject'>('issue')
const invoiceNo = ref('')
const reason = ref('')
const saving = ref(false)
const error = ref('')
const pdf = ref<File>()
const operation = ref<'resend' | 'revoke'>()
const ready = computed(() => {
  if (saving.value) return false
  if (props.invoice.status === 'issued') return props.invoice.mailStatus !== 'sending' &&
    (operation.value === 'revoke' ? !!reason.value.trim() : !!operation.value && !!props.invoice.deliveryId)
  return props.invoice.status === 'pending' && (action.value === 'issue'
    ? !!invoiceNo.value.trim() && !!pdf.value : !!reason.value.trim())
})

function selectFile(event: Event) {
  const field = event.target as HTMLInputElement
  const file = field.files?.[0]
  pdf.value = undefined
  error.value = ''
  if (!file) return
  if (!/\.pdf$/i.test(file.name) || file.type !== 'application/pdf' || !file.size || file.size > 5 * 1024 * 1024) {
    error.value = '请选择不超过 5 MB 的 PDF 文件。'
    field.value = ''
    return
  }
  pdf.value = file
}

async function save() {
  if (!ready.value) return
  saving.value = true
  error.value = ''
  try {
    if (operation.value === 'revoke') {
      await revokeInvoice(props.invoice, reason.value.trim())
      feedback.notify('已撤销登记，申请已回到待处理', 'success')
    } else if (action.value === 'reject') {
      await rejectInvoice(props.invoice.id, reason.value.trim())
      feedback.notify('已驳回申请', 'success')
    } else {
      const result = operation.value === 'resend'
        ? await resendInvoice(props.invoice)
        : await issueInvoice(props.invoice.id, invoiceNo.value.trim(), pdf.value!)
      if (result.mailStatus === 'sent') {
        feedback.notify(operation.value ? '已重新发送发票邮件' : '已开票，邮件已发送', 'success')
      } else {
        feedback.notify('发票已保存。' + (result.mailError || '发送结果待确认，请刷新后查看。'), 'warning', 8000)
      }
    }
    emit('refresh')
  } catch (cause) {
    const code = cause instanceof ApiError ? (cause.details as { code?: string } | undefined)?.code : undefined
    if (code === 'INVOICE_PROCESSED' || code === 'INVOICE_NOT_FOUND' || code === 'INVOICE_MAIL_BUSY') {
      feedback.notify(toUserMessage(cause), 'warning')
      emit('refresh')
    } else {
      error.value = cause instanceof ApiError ? toUserMessage(cause) : '处理结果暂未确认，请先刷新列表核对开票和邮件状态。'
    }
  } finally {
    saving.value = false
  }
}

// The action bar stays visible even when the confirmation text is below the fold.
watch([operation, error], () => {
  if (!operation.value && !error.value) return
  if (operation.value === 'revoke') revokeReason.value?.focus({ preventScroll: true })
  if (body.value) body.value.scrollTop = body.value.scrollHeight
}, { flush: 'post' })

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
      <div ref="body" class="drawer-body">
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
          <small v-if="invoice.revokedAt">{{ invoiceDate(invoice.revokedAt) }} 撤销上次登记。原因：{{ invoice.revokeReason }}</small>
          <label>
            <span>处理方式</span>
            <select v-model="action" :disabled="saving" @change="error = ''; pdf = undefined">
              <option value="issue">上传发票并发送</option>
              <option value="reject">驳回申请</option>
            </select>
          </label>
          <template v-if="action === 'issue'">
            <label>
              <span>发票号码</span>
              <input v-model="invoiceNo" :disabled="saving" required maxlength="64" autocomplete="off"
                placeholder="请输入已开具的发票号码" />
            </label>
            <label>
              <span>发票 PDF</span>
              <input class="pdf-picker" type="file" accept=".pdf,application/pdf" required :disabled="saving" @change="selectFile" />
              <small>请上传开票系统出具的原始 PDF，文件不超过 5 MB。请核对号码、抬头和金额。</small>
            </label>
            <p class="delivery-note">确认后，系统会将附件发至 <strong>{{ invoice.email }}</strong>，用户也可以在订单中心下载。</p>
          </template>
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
              <dt>邮件状态</dt><dd>{{ invoice.mailStatus ? mailStates[invoice.mailStatus] : '未上传 PDF' }}</dd>
              <template v-if="invoice.mailAttempts">
                <dt>发送次数</dt><dd>{{ invoice.mailAttempts }} 次</dd>
              </template>
              <template v-if="invoice.lastSentAt">
                <dt>上次发送成功</dt><dd>{{ invoiceDate(invoice.lastSentAt) }}</dd>
              </template>
            </template>
            <template v-else>
              <dt>驳回原因</dt><dd>{{ invoice.rejectReason }}</dd>
            </template>
            <dt>处理时间</dt><dd>{{ invoice.processedAt ? invoiceDate(invoice.processedAt) : '—' }}</dd>
          </dl>
          <template v-if="invoice.status === 'issued'">
            <p v-if="!invoice.deliveryId" class="delivery-note">这笔旧记录没有 PDF。请先撤销开票，再上传原始文件并确认发送。</p>
            <p v-else-if="invoice.mailError" class="drawer-error">{{ invoice.mailError }}</p>
            <p v-else-if="invoice.mailStatus === 'unknown'" class="delivery-note">请先确认收件情况，避免重复发送。</p>
            <p v-else-if="invoice.mailStatus === 'sending'" class="delivery-note">邮件正在发送，请稍后刷新列表。</p>
            <template v-if="operation === 'revoke'">
              <label>
                <span>撤销原因</span>
                <textarea ref="revokeReason" v-model="reason" :disabled="saving" rows="2" maxlength="500" required placeholder="请说明本次撤销的原因" />
              </label>
              <p class="drawer-error">撤销后，申请退回待处理，旧 PDF 将无法再次下载。已发送的邮件和已下载的文件无法收回。此操作不会在开票系统作废发票。</p>
            </template>
            <p v-if="operation === 'resend'" class="delivery-note">将同一份发票 PDF 重新发送至 <strong>{{ invoice.email }}</strong>。</p>
            <p v-if="error" class="drawer-error" role="alert">{{ error }}</p>
          </template>
        </section>
      </div>
      <footer class="drawer-footer">
        <template v-if="invoice.status === 'issued' && !operation && invoice.mailStatus !== 'sending'">
          <button class="secondary-button revoke" @click="operation = 'revoke'">撤销开票</button>
          <button class="secondary-button" @click="emit('close')">关闭</button>
          <button v-if="invoice.deliveryId" class="primary-button" @click="operation = 'resend'">重新发送邮件</button>
        </template>
        <template v-else>
          <button v-if="operation" class="secondary-button" :disabled="saving" @click="operation = undefined; error = ''; reason = ''">取消</button>
          <button v-else class="secondary-button" :disabled="saving" @click="emit('close')">{{ invoice.status === 'pending' ? '取消' : '关闭' }}</button>
          <button v-if="operation || invoice.status === 'pending'" class="primary-button"
            :class="{ 'danger-button': operation === 'revoke' || action === 'reject' }" :disabled="!ready" @click="save">
            {{ saving ? '处理中…' : operation === 'revoke' ? '确认撤销' : operation === 'resend' ? '确认重发' : action === 'issue' ? '确认开票并发送' : '确认驳回' }}
          </button>
        </template>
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
.drawer-error { margin-top: 14px; line-height: 1.6; }
.drawer-footer { flex-wrap: wrap; }
.drawer-footer .revoke { color: var(--danger, #be123c); margin-right: auto; }
.delivery-note { margin: 14px 0 0; font-size: 13px; line-height: 1.65; }
.pdf-picker { height: auto; padding: 8px; width: 100%; }
.pdf-picker::file-selector-button {
  color: var(--brand); padding: 5px 10px; border: 1px solid var(--border); border-radius: 6px;
  background: transparent; cursor: pointer; margin-right: 10px;
}
:deep(.cell-copy-text) { white-space: normal; }
:deep(.cell-copy-btn) { opacity: 1; }
@media (max-width: 520px) {
  .form-section { padding: 14px; }
  dl { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  dd { margin-bottom: 8px; }
}
</style>
