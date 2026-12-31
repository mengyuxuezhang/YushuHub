<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ReceiptText } from '@lucide/vue'
import { toUserMessage } from '@/api/client'
import { listInvoices, saveInvoiceSettings, type Invoice, type InvoicePage } from '@/api/invoices'
import CopyText from '@/components/common/CopyText.vue'
import DataPagination from '@/components/common/DataPagination.vue'
import SearchToolbar from '@/components/common/SearchToolbar.vue'
import StatusBadge from '@/components/common/StatusBadge.vue'
import { useFeedbackStore } from '@/stores/feedback'
import { invoiceAmount, invoiceDate, invoiceStates, mailStates } from '@/utils/invoices'
import InvoiceDrawer from './InvoiceDrawer.vue'

const feedback = useFeedbackStore()
const search = ref('')
const query = reactive({ page: 1, pageSize: 20, search: '', status: 'all' })
const result = ref<InvoicePage>()
const selected = ref<Invoice>()
const loading = ref(false)
const switching = ref(false)
const busy = computed(() => loading.value || switching.value || !!selected.value)
const error = ref('')

async function load() {
  if (busy.value) return
  loading.value = true
  error.value = ''
  try {
    let page = await listInvoices(query)
    // Processing the last pending request can remove the current page.
    if (!page.items.length && query.page > Math.max(1, page.totalPages)) {
      query.page = Math.max(1, page.totalPages)
      page = await listInvoices(query)
    }
    query.page = page.page
    result.value = page
  } catch (cause) {
    result.value = undefined
    error.value = toUserMessage(cause)
  } finally {
    loading.value = false
  }
}

function submit(reset = false) {
  if (busy.value) return
  if (reset) query.status = 'all'
  query.search = search.value.trim()
  query.page = 1
  void load()
}

async function toggle() {
  if (!result.value || busy.value) return
  switching.value = true
  const enable = !result.value.enabled
  try {
    const confirmed = await feedback.confirm({
      title: enable ? '开启开票申请？' : '关闭开票申请？',
      message: enable
        ? '用户可以在订单中心提交开票申请。请先配置邮件服务。上传发票 PDF 并确认后，系统将自动发至收票邮箱。'
        : '用户将看到“暂时不支持开票”的提示。已提交的申请仍可处理。',
      confirmText: enable ? '开启' : '关闭',
      tone: enable ? 'primary' : 'danger',
    })
    if (!confirmed) return
    const settings = await saveInvoiceSettings(enable)
    result.value.enabled = settings.enabled
    feedback.notify(settings.enabled ? '开票申请已开启' : '开票申请已关闭', 'success')
  } catch (cause) {
    feedback.notify(toUserMessage(cause), 'error')
  } finally {
    switching.value = false
  }
}

function finish() {
  selected.value = undefined
  void load()
}

onMounted(load)
defineExpose({ busy, load })
</script>

<template>
  <section v-if="result" class="panel-card invoice-policy">
    <ReceiptText :size="22" aria-hidden="true" />
    <div>
      <strong>允许用户申请开票</strong>
      <p>{{ result.enabled ? '用户可在订单中心选择一笔或多笔订单申请开票。' : '订单中心将提示暂时不支持开票，已有申请仍可处理。' }}</p>
    </div>
    <button type="button" role="switch" aria-label="允许用户申请开票" :aria-checked="result.enabled"
      :disabled="busy" @click="toggle">
      {{ result.enabled ? '已开启' : '已关闭' }}<span aria-hidden="true" />
    </button>
  </section>
  <SearchToolbar v-model="search" field="all" :fields="[]" :loading="busy" class="invoice-search"
    placeholder="搜索抬头、申请人或订单号"
    :result-text="result ? `共 ${result.total} 条` : ''"
    @search="submit()" @reset="submit(true)">
    <select v-model="query.status" aria-label="开票状态" :disabled="busy" @change="submit()">
      <option value="all">全部状态</option>
      <option v-for="(state, key) in invoiceStates" :key="key" :value="key">{{ state.label }}</option>
    </select>
  </SearchToolbar>
  <div class="table-panel panel-card invoice-list">
    <div v-if="loading" class="table-loading" role="status">正在加载开票申请…</div>
    <div v-else-if="error" class="invoice-message" role="alert">
      <span>{{ error }}</span><button class="secondary-button" @click="load">重新加载</button>
    </div>
    <template v-else-if="result">
      <div v-if="result.items.length" class="data-table-scroll">
        <table class="data-table business-data-table" aria-label="开票申请">
          <thead>
            <tr>
              <th>申请时间 / 编号</th><th>申请人</th><th>发票抬头</th>
              <th>开票金额</th><th>状态</th><th class="action-column">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in result.items" :key="item.id">
              <td>
                {{ invoiceDate(item.createdAt) }}
                <small><CopyText :text="item.id" mono max="165px" /></small>
              </td>
              <td class="applicant">
                <strong>{{ item.displayName || item.username || item.userId }}</strong>
                <small v-if="item.displayName && item.username">{{ item.username }}</small>
              </td>
              <td class="invoice-title">
                <strong>{{ item.title }}</strong>
                <small>{{ item.titleType === 'company' ? '企业' : '个人' }}</small>
              </td>
              <td>
                <span class="metric-number compact">{{ invoiceAmount(item.amountFen) }}</span>
                <small>{{ item.orders.length }} 笔订单</small>
              </td>
              <td class="invoice-status">
                <StatusBadge v-bind="invoiceStates[item.status]" />
                <small v-if="item.status === 'issued'" :class="{ 'mail-alert': item.mailStatus !== 'sent' }">
                  {{ item.mailStatus ? mailStates[item.mailStatus] : '未上传 PDF' }}
                </small>
                <small v-else-if="item.status === 'pending' && item.revokedAt">已撤销，待重办</small>
              </td>
              <td class="action-column">
                <button class="text-button" :disabled="busy" @click="selected = item">
                  {{ item.status === 'pending' ? '处理申请' : '查看详情' }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="invoice-message" role="status">
        <ReceiptText :size="32" aria-hidden="true" />
        {{ query.search || query.status !== 'all' ? '没有符合条件的申请' : '暂无开票申请' }}
      </div>
      <DataPagination :page="result.page" :page-size="result.pageSize" :total="result.total"
        :total-pages="result.totalPages" :loading="busy"
        @update:page="query.page = $event; load()" @update:page-size="query.pageSize = $event; query.page = 1; load()" />
    </template>
  </div>
  <InvoiceDrawer v-if="selected" :invoice="selected" @close="selected = undefined" @refresh="finish" />
</template>

<style scoped>
.invoice-policy {
  display: flex;
  gap: 14px;
  align-items: center;
  padding: 18px 20px;
  margin-bottom: 14px;
  font-size: 14px;
  box-shadow: none;
}
.invoice-policy > svg { color: var(--brand); flex-shrink: 0; }
.invoice-policy p { margin-top: 4px; font-size: 13px; }
.invoice-policy button {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
  padding: 8px 0;
  margin-left: auto;
  color: var(--muted);
  font-size: 13px;
  border: 0;
  background: none;
}
.invoice-policy button:disabled { opacity: .65; cursor: default; }
.invoice-policy button span {
  width: 40px;
  padding: 3px;
  background: #64748b;
  border-radius: 12px;
}
.invoice-policy button span::before {
  content: '';
  display: block;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: white;
}
.invoice-policy [aria-checked=true] { color: var(--brand); }
.invoice-policy [aria-checked=true] span { background: currentColor; }
.invoice-policy [aria-checked=true] span::before { transform: translateX(16px); }
.invoice-list { container-type: inline-size; }
.invoice-list table { min-width: 800px; }
.invoice-list td { max-width: 240px; overflow-wrap: anywhere; }
.invoice-status .mail-alert { color: var(--danger, #b54708); }
.invoice-message {
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 12px;
  min-height: 270px;
  padding: 16px;
  text-align: center;
  color: var(--muted);
  font-size: 14px;
}
@container (max-width: 820px) {
  .invoice-list table, .invoice-list tbody { display: block; min-width: 0; }
  .invoice-list thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  .invoice-list tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px;
    padding: 16px;
    border-bottom: 1px solid var(--border);
  }
  .invoice-list td { width: auto; height: auto; max-width: none; padding: 0; border: 0; }
  .invoice-list .invoice-status { grid-area: 1 / 2; text-align: right; }
  .invoice-list .applicant, .invoice-list .invoice-title { grid-column: span 2; }
  .invoice-list .applicant::before { content: '申请人　'; color: var(--muted); }
  .invoice-list .invoice-title::before { content: '抬头　　'; color: var(--muted); }
  .invoice-list .applicant small, .invoice-list .invoice-title small { display: inline; margin-left: 8px; }
}
@media (max-width: 720px) {
  .invoice-search :deep(.search-control), .invoice-search.query-toolbar :deep(select) { flex: none; }
  .invoice-policy > svg { display: none; }
  .invoice-policy button { flex-direction: column-reverse; gap: 6px; }
}
</style>
