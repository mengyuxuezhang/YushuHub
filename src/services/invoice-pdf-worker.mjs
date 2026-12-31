import { parentPort, workerData } from 'node:worker_threads'
import { PDFDocument, PDFArray, PDFDict, PDFName, PDFStream } from 'pdf-lib'

function unsafe(object) {
  if (object instanceof PDFStream) return unsafe(object.dict)
  if (object instanceof PDFArray) return object.asArray().some(unsafe)
  if (!(object instanceof PDFDict)) return false
  // Indirect references are checked separately by enumerateIndirectObjects.
  if (['JS', 'JavaScript', 'AA'].some(key => object.has(PDFName.of(key)))) return true
  if (['/Launch', '/JavaScript', '/SubmitForm', '/ImportData'].includes(String(object.get(PDFName.of('S'))))) return true
  return object.values().some(unsafe)
}

async function inspect() {
  const doc = await PDFDocument.load(workerData, { updateMetadata: false, throwOnInvalidObject: true })
  if (!doc.getPageCount()) return false
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (unsafe(object)) return false
  }
  return true
}

if (parentPort) parentPort.postMessage(await inspect().catch(() => false))
