import { api } from './client'
import { pageQueryString, type PageQuery, type PageResult } from '@/types/pagination'

export type InvoiceStatus = 'pending' | 'issued' | 'rejected'

export interface Invoice {
  id: string
  userId: string
  username: string
  displayName: string
  titleType: 'personal' | 'company'
  title: string
  taxId: string
  email: string
  amountFen: number
  orders: { id: string; orderNo: string; cardName: string; packageName: string; amountFen: number }[]
  status: InvoiceStatus
  invoiceNo: string
  deliveryId: string | null
  mailStatus: 'sending' | 'sent' | 'failed' | 'unknown' | null
  mailError: string
  mailAttempts: number
  lastSentAt: string | null
  revokedAt: string | null
  revokeReason: string
  rejectReason: string
  createdAt: string
  processedAt: string | null
}

export type InvoicePage = PageResult<Invoice> & { enabled: boolean }
type InvoiceResult = Pick<Invoice, 'id' | 'status'>
const post = (input: unknown) => ({ method: 'POST', body: JSON.stringify(input) })

export const listInvoices = (query: PageQuery) => api<InvoicePage>(`/api/invoices${pageQueryString(query)}`)
export const saveInvoiceSettings = (enabled: boolean) =>
  api<{ enabled: boolean }>('/api/invoices/settings', post({ enabled }))
type MailResult = InvoiceResult & Pick<Invoice, 'mailStatus' | 'mailError'>
export function issueInvoice(id: string, invoiceNo: string, pdf: File) {
  const body = new FormData()
  body.append('invoiceNo', invoiceNo)
  body.append('pdf', pdf)
  return api<MailResult>(`/api/invoices/${encodeURIComponent(id)}/issue`, {
    method: 'POST', body, signal: AbortSignal.timeout(120_000),
  })
}
const version = (invoice: Invoice) => ({ deliveryId: invoice.deliveryId, mailAttempts: invoice.mailAttempts })
export const resendInvoice = (invoice: Invoice) =>
  api<MailResult>(`/api/invoices/${encodeURIComponent(invoice.id)}/resend`, {
    ...post(version(invoice)), signal: AbortSignal.timeout(120_000),
  })
export const revokeInvoice = (invoice: Invoice, reason: string) =>
  api<InvoiceResult>(`/api/invoices/${encodeURIComponent(invoice.id)}/revoke`, post({ ...version(invoice), reason }))
export const rejectInvoice = (id: string, rejectReason: string) =>
  api<InvoiceResult>(`/api/invoices/${encodeURIComponent(id)}/reject`, post({ rejectReason }))
