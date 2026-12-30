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
export const issueInvoice = (id: string, invoiceNo: string) =>
  api<InvoiceResult>(`/api/invoices/${encodeURIComponent(id)}/issue`, post({ invoiceNo }))
export const rejectInvoice = (id: string, rejectReason: string) =>
  api<InvoiceResult>(`/api/invoices/${encodeURIComponent(id)}/reject`, post({ rejectReason }))
