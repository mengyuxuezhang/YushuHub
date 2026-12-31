import multer from 'multer'
import { invoicePdfLimit } from '../services/invoice-pdf.mjs'
import { requireAuth, requireClientAuth, requirePermission } from '../middleware/auth.mjs'
import { listClientOrders, listInvoices } from '../repositories/invoices.mjs'
import { changeDelivery, invoiceDocument, InvoiceError, processInvoice, requestInvoice, saveInvoiceSettings } from '../services/invoices.mjs'

function handle(operation, successStatus = 200) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      const data = await operation(req)
      if (Buffer.isBuffer(data)) {
        res.set('X-Content-Type-Options', 'nosniff').attachment('invoice.pdf').type('application/pdf').send(data)
        return
      }
      res.status(successStatus).json({ success: true, data })
    } catch (err) {
      if (err instanceof InvoiceError) {
        res.status(err.status).json({ success: false, error: err.message, code: err.code })
        return
      }
      // Driver errors can contain the full INSERT statement including billing details.
      console.error('[invoices]', err?.code || 'INTERNAL_ERROR')
      res.status(500).json({ success: false, error: '订单与开票服务暂不可用，请稍后重试' })
    }
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fields: 1, fileSize: invoicePdfLimit + 1, fieldSize: 512 },
}).single('pdf')

function receiveInvoice(req, res, next) {
  upload(req, res, error => {
    if (!error) return next()
    const tooLarge = error.code === 'LIMIT_FILE_SIZE'
    res.status(tooLarge ? 413 : 400).json({ success: false, error: tooLarge ? '发票 PDF 不能超过 5 MB' : '请上传一份发票 PDF' })
  })
}

export function registerInvoiceRoutes(app, { keyOwnerUserIdForEndUser, getPlatformSettings }) {
  const admin = [requireAuth, requirePermission('payments.manage', '开票管理')]
  const owner = req => keyOwnerUserIdForEndUser(req.clientUser.id)

  app.get('/api/client/payment-orders', requireClientAuth, handle(async req =>
    listClientOrders(await owner(req), req.clientUser.id, req.query)))
  app.post('/api/client/invoices', requireClientAuth, handle(async req =>
    requestInvoice(await owner(req), req.clientUser.id, req.body || {}), 201))

  app.get('/api/client/invoices/:id/pdf/:deliveryId', requireClientAuth, handle(async req =>
    invoiceDocument(await owner(req), req.clientUser.id, req.params.id, req.params.deliveryId)))

  app.get('/api/invoices', ...admin, handle(req => listInvoices(req.ownerUserId, req.query)))
  app.post('/api/invoices/settings', ...admin, handle(req =>
    saveInvoiceSettings(req.ownerUserId, req.actorUserId, req.body?.enabled)))
  app.post('/api/invoices/:id/issue', ...admin, receiveInvoice, handle(req =>
    processInvoice(req.ownerUserId, req.actorUserId, req.params.id, 'issued', req.body || {}, req.file, getPlatformSettings)))
  for (const action of ['revoke', 'resend']) {
    app.post(`/api/invoices/:id/${action}`, ...admin, handle(req =>
      changeDelivery(req.ownerUserId, req.actorUserId, req.params.id, action, req.body || {}, getPlatformSettings)))
  }
  app.post('/api/invoices/:id/reject', ...admin, handle(req =>
    processInvoice(req.ownerUserId, req.actorUserId, req.params.id, 'rejected', req.body || {})))
}
