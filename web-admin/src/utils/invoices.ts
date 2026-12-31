import type { InvoiceStatus } from '@/api/invoices'

export const invoiceStates: Record<InvoiceStatus, { label: string; status: string }> = {
  pending: { label: '待处理', status: 'queued' },
  issued: { label: '已开票', status: 'succeeded' },
  rejected: { label: '已驳回', status: 'failed' },
}

export const mailStates = {
  sending: '邮件发送中', sent: '邮件已发送', failed: '邮件发送失败', unknown: '发送结果待确认',
}

export const invoiceAmount = (fen: number) => `¥${(fen / 100).toFixed(2)}`
export const invoiceDate = (date: string) => new Date(date).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
})
