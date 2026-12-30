import { requireAuth, requireClientAuth, requirePermission } from '../middleware/auth.mjs'
import { listClientOrders, listInvoices } from '../repositories/invoices.mjs'
import { InvoiceError, processInvoice, requestInvoice, saveInvoiceSettings } from '../services/invoices.mjs'

function handle(operation, successStatus = 200) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      const data = await operation(req)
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

export function registerInvoiceRoutes(app, { keyOwnerUserIdForEndUser }) {
  const admin = [requireAuth, requirePermission('payments.manage', '开票管理')]
  const owner = req => keyOwnerUserIdForEndUser(req.clientUser.id)

  app.get('/api/client/payment-orders', requireClientAuth, handle(async req =>
    listClientOrders(await owner(req), req.clientUser.id, req.query)))
  app.post('/api/client/invoices', requireClientAuth, handle(async req =>
    requestInvoice(await owner(req), req.clientUser.id, req.body || {}), 201))

  app.get('/api/invoices', ...admin, handle(req => listInvoices(req.ownerUserId, req.query)))
  app.post('/api/invoices/settings', ...admin, handle(req =>
    saveInvoiceSettings(req.ownerUserId, req.actorUserId, req.body?.enabled)))
  app.post('/api/invoices/:id/issue', ...admin, handle(req =>
    processInvoice(req.ownerUserId, req.actorUserId, req.params.id, 'issued', req.body || {})))
  app.post('/api/invoices/:id/reject', ...admin, handle(req =>
    processInvoice(req.ownerUserId, req.actorUserId, req.params.id, 'rejected', req.body || {})))
}
