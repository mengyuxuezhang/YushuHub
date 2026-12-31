import nodemailer from 'nodemailer'
import { finishMail } from '../repositories/invoice-delivery.mjs'

export async function sendInvoiceMail(settings, { email, pdf, number, amountFen }) {
  if (!settings?.smtpHost || !settings.smtpPort || !settings.smtpUser || !settings.smtpPass || !settings.smtpFromEmail) {
    return '邮件服务未配置完整，请保存 SMTP 配置后重新发送。'
  }
  const transport = nodemailer.createTransport({
    host: settings.smtpHost, port: Number(settings.smtpPort), secure: Boolean(settings.smtpSecure),
    auth: { user: settings.smtpUser, pass: settings.smtpPass },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000, dnsTimeout: 10000,
    disableFileAccess: true, disableUrlAccess: true,
  })
  const result = await transport.sendMail({
    from: { name: settings.smtpFromName || '', address: settings.smtpFromEmail },
    to: { name: '', address: email },
    subject: '您的电子发票',
    text: `您好，您的电子发票已开具，请查收附件。\n发票号码：${number}\n开票金额：¥${(amountFen / 100).toFixed(2)}\n您也可以在订单中心查看和下载发票。`,
    attachments: [{ filename: '电子发票.pdf', content: pdf, contentType: 'application/pdf' }],
  })
  return result.accepted?.length === 1 ? null : '邮件服务未接受收票地址，请核对邮箱后重试。'
}

// SMTP has external side effects. Never invoke it inside the retried transaction.
export async function deliverInvoice(job, getPlatformSettings) {
  let mailError
  try {
    mailError = await sendInvoiceMail(await getPlatformSettings('platform'), job)
  } catch (err) {
    // SMTP responses can contain addresses or server details. Only return fixed hints.
    mailError = err?.code === 'EAUTH' ? '邮件服务认证失败，请检查 SMTP 账号和密码。'
      : '邮件未确认发送成功，请检查邮件服务和收票邮箱后重试。'
  }
  const recorded = await finishMail(job.deliveryId, job.attempt, mailError).catch(err => {
    // Do not turn a committed issue into an apparent failure and invite a duplicate send.
    console.error('[invoice-mail] failed to record result', err?.code || 'INTERNAL_ERROR')
    return false
  })
  const mailStatus = recorded ? (mailError ? 'failed' : 'sent') : 'unknown'
  return { id: job.id, status: 'issued', mailStatus, mailError: mailError || '' }
}
