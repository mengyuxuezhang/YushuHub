import { Worker } from 'node:worker_threads'

export const invoicePdfLimit = 5 * 1024 * 1024

// Parse untrusted PDF structures away from the request loop. Never rewrite the signed original.
export async function validInvoicePdf(file) {
  const pdf = file?.buffer
  if (file?.mimetype !== 'application/pdf' || !/\.pdf$/i.test(file.originalname) ||
      !Buffer.isBuffer(pdf) || !pdf.length || pdf.length > invoicePdfLimit ||
      !pdf.subarray(0, 8).toString('latin1').startsWith('%PDF-') ||
      !/%%EOF\s*$/.test(pdf.subarray(-1024).toString('latin1'))) return false
  const worker = new Worker(new URL('./invoice-pdf-worker.mjs', import.meta.url), {
    workerData: pdf, resourceLimits: { maxOldGenerationSizeMb: 96 },
    stdout: true, stderr: true, execArgv: [],
  })
  try {
    return await new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 5000)
      worker.once('message', value => resolve(value === true))
      worker.once('error', () => resolve(false))
      worker.once('exit', () => { clearTimeout(timer); resolve(false) })
    })
  } finally {
    await worker.terminate()
  }
}
