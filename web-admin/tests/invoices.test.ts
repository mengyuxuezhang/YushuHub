import { createPinia } from 'pinia'
import { createApp, nextTick } from 'vue'
import type { Invoice, InvoicePage } from '@/api/invoices'
import { useAuthStore } from '@/stores/auth'
import { useFeedbackStore } from '@/stores/feedback'
import BusinessOperationsView from '@/views/business/BusinessOperationsView.vue'

const pending: Invoice = {
  deliveryId: null, mailAttempts: 0, mailStatus: null, lastSentAt: null, revokedAt: null, revokeReason: '', mailError: '',
  id: 'request/1', userId: 'u1', username: 'sample', displayName: '示例用户',
  titleType: 'company', title: '测试科技有限公司', taxId: 'TEST123456789', email: 'bill@example.com',
  amountFen: 4089, status: 'pending', invoiceNo: '', rejectReason: '', createdAt: '2026-10-17T07:00:00Z', processedAt: null,
  orders: [
    { id: '1', orderNo: 'ORDER01', cardName: '月卡', packageName: '基础版', amountFen: 2990 },
    { id: '2', orderNo: 'ORDER02', cardName: '周卡', packageName: '标准版', amountFen: 1099 },
  ],
}
function choosePdf(host: HTMLElement, name = 'invoice.pdf') {
  const input = host.querySelector<HTMLInputElement>('input[type=file]')!
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['test'], name, { type: 'application/pdf' })] })
  input.dispatchEvent(new Event('change'))
}
const list: InvoicePage = { items: [pending], page: 1, pageSize: 20, total: 1, totalPages: 1, enabled: false }
const response = (data: unknown, status = 200, error = '', code = '') => new Response(JSON.stringify({ success: status === 200, data, error, code }), {
  status, headers: { 'content-type': 'application/json' },
})
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }

async function mountPage(permissions = ['payments.manage']) {
  const pinia = createPinia()
  useAuthStore(pinia).user = { id: 'admin', username: 'operator', permissionKeys: permissions }
  const feedback = useFeedbackStore(pinia)
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async path => {
    if (String(path).startsWith('/api/invoices')) return response(list)
    if (String(path).startsWith('/api/payment-orders')) return response({ ...list, items: [] })
    return response([])
  })
  const host = document.body.appendChild(document.createElement('div'))
  const app = createApp(BusinessOperationsView, { section: 'payments' })
  app.use(pinia)
  app.mount(host)
  onTestFinished(() => { app.unmount(); host.remove() })
  const button = (title: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === title)!
  const input = (selector: string, value: string, event = 'input') => {
    const field = host.querySelector<HTMLInputElement>(selector)!
    field.value = value
    field.dispatchEvent(new Event(event))
  }
  await settle()
  expect(request).toHaveBeenCalledTimes(2)
  request.mockClear()
  const open = async () => { button('开票管理').click(); await settle() }
  return { request, host, feedback, button, input, open }
}

it('hides the invoice tab without the payment permission', async () => {
  const { button, request } = await mountPage(['credits.manage'])
  expect(button('开票管理')).toBeUndefined()
  expect(request).not.toHaveBeenCalled()
})

it('only changes the switch after confirmation and a successful server response', async () => {
  const { button, feedback, request, open } = await mountPage()
  await open()
  expect(button('已关闭').getAttribute('aria-checked')).toBe('false')
  button('已关闭').click()
  feedback.resolveConfirm(false)
  await settle()
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(response({ enabled: true }))
  button('已关闭').click()
  feedback.resolveConfirm(true)
  await settle()
  expect(request).toHaveBeenLastCalledWith('/api/invoices/settings', expect.objectContaining({ method: 'POST', body: '{"enabled":true}' }))
  expect(button('已开启').getAttribute('aria-checked')).toBe('true')
  request.mockResolvedValueOnce(response(null, 403, '无权修改'))
  button('已开启').click()
  feedback.resolveConfirm(true)
  await settle()
  expect(button('已开启').getAttribute('aria-checked')).toBe('true')
  expect(feedback.toasts.at(-1)?.message).toBe('无权修改')
})

it('retries list failures and keeps applied search, status and page separate from payment order filters', async () => {
  const { request, host, button, input, open } = await mountPage()
  request.mockResolvedValueOnce(response(null, 503, '加载失败'))
  await open()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('加载失败')
  expect(host.querySelector('[role="switch"]')).toBeNull()
  button('重新加载').click()
  await settle()
  request.mockResolvedValueOnce(response({ ...list, total: 21, totalPages: 2 }))
  input('input[aria-label="搜索关键词"]', ' ORDER01 ')
  input('select[aria-label="开票状态"]', 'pending', 'change')
  await settle()
  expect(request.mock.calls.at(-1)?.[0]).toBe('/api/invoices?page=1&pageSize=20&search=ORDER01&status=pending')
  input('input[aria-label="搜索关键词"]', 'other')
  host.querySelector<HTMLButtonElement>('button[aria-label="下一页"]')!.click()
  await settle()
  expect(request.mock.calls.at(-1)?.[0]).toBe('/api/invoices?page=2&pageSize=20&search=ORDER01&status=pending')
  request.mockResolvedValueOnce(response({ ...list, items: [], total: 0 }))
  button('重置').click()
  await settle()
  expect(request.mock.calls.at(-1)?.[0]).toBe('/api/invoices?page=1&pageSize=20')
  expect(host.textContent).toContain('暂无开票申请')
  button('支付订单').click()
  await settle()
  expect(host.querySelector<HTMLInputElement>('input[aria-label="搜索关键词"]')?.value).toBe('')
})

it('handles a merged request while new applications are disabled, submitting the invoice number just once', async () => {
  const { request, host, button, input, open } = await mountPage()
  await open()
  expect(host.textContent).toContain('2 笔订单')
  expect(host.textContent).toContain('¥40.89')
  button('处理申请').click()
  await settle()
  const detail = host.querySelector('dialog[open]')!
  for (const value of ['ORDER01', 'ORDER02', '¥29.90', '¥10.99', pending.taxId, pending.email]) {
    expect(detail.textContent).toContain(value)
  }
  input('dialog input', '  ')
  await nextTick()
  expect(button('确认开票并发送').disabled).toBe(true)
  input('dialog input', ' 0001122 ')
  await nextTick()
  expect(button('确认开票并发送').disabled).toBe(true)
  choosePdf(host, 'other.txt')
  await nextTick()
  expect(button('确认开票并发送').disabled).toBe(true)
  choosePdf(host)
  await nextTick()
  request.mockResolvedValueOnce(response({ id: pending.id, status: 'issued', mailStatus: 'sent' }))
    .mockResolvedValueOnce(response({ ...list, items: [{ ...pending, status: 'issued', invoiceNo: '0001122' }] }))
  button('确认开票并发送').click()
  button('确认开票并发送').click()
  await settle()
  expect(request).toHaveBeenCalledTimes(3)
  expect(request).toHaveBeenNthCalledWith(2, '/api/invoices/request%2F1/issue',
    expect.objectContaining({ method: 'POST', body: expect.any(FormData) }))
  const body = request.mock.calls[1]?.[1]?.body as FormData
  expect(body.get('invoiceNo')).toBe('0001122')
  expect((body.get('pdf') as File).name).toBe('invoice.pdf')
  expect(host.querySelector('dialog')).toBeNull()
  button('查看详情').click()
  await settle()
  expect(host.querySelector('dialog')?.textContent).toContain('0001122')
  expect(host.querySelector('dialog input')).toBeNull()
  expect(button('重新发送邮件')).toBeUndefined()
  expect(host.textContent).toContain('没有 PDF')
  button('撤销开票').click()
  await nextTick()
  expect(button('确认撤销').disabled).toBe(true)
  expect(host.textContent).toContain('不会在开票系统作废发票')
  input('dialog textarea', ' 登记错误 ')
  await nextTick()
  request.mockResolvedValueOnce(response({ status: 'pending' }))
  button('确认撤销').click()
  await settle()
  expect(request).toHaveBeenCalledWith('/api/invoices/request%2F1/revoke',
    expect.objectContaining({ method: 'POST', body: '{"deliveryId":null,"mailAttempts":0,"reason":"登记错误"}' }))
})

it('keeps the drawer open for a duplicate invoice number', async () => {
  const { request, host, button, input, open } = await mountPage()
  await open()
  button('处理申请').click()
  await settle()
  input('dialog input', '0011')
  choosePdf(host)
  await nextTick()
  request.mockResolvedValueOnce(response(null, 409, '此发票号码已登记', 'INVOICE_NUMBER_USED'))
  button('确认开票并发送').click()
  await settle()
  expect(host.querySelector('dialog [role="alert"]')?.textContent).toContain('此发票号码已登记')
  expect(host.querySelector<HTMLInputElement>('dialog input')?.value).toBe('0011')
})

it('distinguishes mail failure and allows a confirmed resend only to the original address', async () => {
  const { request, host, button, feedback, open } = await mountPage()
  const item = { ...pending, status: 'issued', deliveryId: 'doc', mailStatus: 'failed', mailAttempts: 1, mailError: '请检查 SMTP 配置' }
  request.mockResolvedValueOnce(response({ ...list, items: [item] }))
  await open()
  expect(host.textContent).toContain('邮件发送失败')
  button('查看详情').click()
  await nextTick()
  expect(host.textContent).toContain(item.mailError)
  button('重新发送邮件').click()
  await nextTick()
  expect(host.textContent).toContain(item.email)
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(response({ status: 'issued', mailStatus: 'sent' }))
  button('确认重发').click()
  button('确认重发').click()
  await settle()
  expect(request).toHaveBeenCalledTimes(3)
  expect(request).toHaveBeenCalledWith('/api/invoices/request%2F1/resend',
    expect.objectContaining({ method: 'POST', body: '{"deliveryId":"doc","mailAttempts":1}' }))
  expect(feedback.toasts.at(-1)?.message).toBe('已重新发送发票邮件')
})

it('requires a rejection reason, preserves edits on failure and refreshes a stale request on conflict', async () => {
  const { request, host, button, input, open, feedback } = await mountPage()
  await open()
  button('处理申请').click()
  await settle()
  input('dialog select', 'reject', 'change')
  await nextTick()
  expect(button('确认驳回').disabled).toBe(true)
  input('dialog textarea', ' 请核对税号 ')
  await nextTick()
  request.mockResolvedValueOnce(response(null, 400, '无法处理'))
  button('确认驳回').click()
  await settle()
  expect(request).toHaveBeenLastCalledWith('/api/invoices/request%2F1/reject',
    expect.objectContaining({ method: 'POST', body: '{"rejectReason":"请核对税号"}' }))
  expect(host.querySelector('dialog [role="alert"]')?.textContent).toContain('无法处理')
  expect(host.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(' 请核对税号 ')
  request.mockResolvedValueOnce(response(null, 409, '已处理', 'INVOICE_PROCESSED'))
    .mockResolvedValueOnce(response({ ...list, items: [{ ...pending, status: 'rejected', rejectReason: '请核对税号' }] }))
  button('确认驳回').click()
  await settle()
  expect(feedback.toasts.at(-1)?.message).toBe('已处理')
  expect(host.querySelector('dialog')).toBeNull()
  button('查看详情').click()
  await settle()
  expect(host.querySelector('dialog')?.textContent).toContain('请核对税号')
})
