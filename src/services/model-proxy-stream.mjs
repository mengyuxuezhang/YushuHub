function closedError() { return new Error('downstream_closed') }
const STREAM_DONE = '[DONE]'
const ENCODED_STREAM_DONE = Buffer.from(STREAM_DONE).toString('base64url')

export function waitForModelDrain(res, signal) {
  if (signal.aborted || res.destroyed || res.writableEnded) return Promise.reject(signal.reason || closedError())
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.removeListener('drain', drained)
      res.removeListener('close', closed)
      res.removeListener('error', failed)
      signal.removeEventListener('abort', aborted)
    }
    const drained = () => { cleanup(); resolve() }
    const failed = error => { cleanup(); reject(error) }
    const closed = () => failed(closedError())
    const aborted = () => failed(signal.reason || closedError())
    res.once('drain', drained); res.once('close', closed); res.once('error', failed)
    signal.addEventListener('abort', aborted, { once: true })
    // Covers a close/abort that occurred while handlers were being installed.
    if (signal.aborted || res.destroyed || res.writableEnded) aborted()
  })
}

function isSignedStreamEnd(token, proofHeaders) {
  if (!proofHeaders?.['x-okpa-proof-nonce'] || typeof token !== 'string') return false
  const parts = token.split('.')
  if (parts.length !== 3 || parts.some(part => !part)) return false
  try {
    const proof = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    // This observes the trusted upstream's framing. Desktop still verifies
    // the signature, sequence and payload on the unchanged response bytes.
    if (proof.v !== 1 || proof.final !== true || proof.data !== ENCODED_STREAM_DONE
        || proof.nonce !== proofHeaders['x-okpa-proof-nonce']
        || proof.requestHash !== proofHeaders['x-okpa-request-hash']) return false
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    return header.typ === 'OKPA-RESPONSE' && header.alg === 'EdDSA'
  } catch { return false }
}

// Metadata parsing never changes the bytes forwarded to Desktop (including signed frames).
export async function forwardModelStream(upstream, res, lifecycle, { maxMetadataLine = 1024 * 1024, proofHeaders } = {}) {
  const reader = upstream.body?.getReader()
  let usage = null, requestId = upstream.headers.get('x-request-id') || ''
  if (!reader) return { usage, requestId }
  const decoder = new TextDecoder()
  let line = '', discard = false, upstreamEnded = false
  let terminal = false, terminalCandidate = false, dataLines = 0
  const parse = value => {
    if (value === '' || value === '\r') {
      terminal = dataLines === 1 && terminalCandidate
      dataLines = 0
      terminalCandidate = false
      return
    }
    if (!value.startsWith('data:')) return
    dataLines++
    const data = value.slice(5).trim()
    if (data === STREAM_DONE) {
      terminalCandidate = !proofHeaders?.['x-okpa-proof-nonce']
      return
    }
    try {
      const event = JSON.parse(data)
      if (event.usage) usage = event.usage
      if (event.id) requestId = String(event.id)
      terminalCandidate = isSignedStreamEnd(event.okpa_proof, proofHeaders)
    } catch {}
  }
  try {
    while (true) {
      lifecycle.signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) { upstreamEnded = true; break }
      lifecycle.touch()
      // Observe the complete SSE event before exposing it to a client that
      // closes its HTTP request immediately after the protocol terminator.
      const pieces = decoder.decode(value, { stream: true }).split('\n')
      for (let i = 0; i < pieces.length && !terminal; i++) {
        if (!discard) {
          if (line.length + pieces[i].length > maxMetadataLine) { discard = true; line = '' }
          else line += pieces[i]
        }
        if (i < pieces.length - 1) {
          if (!discard) parse(line)
          else { dataLines++; terminalCandidate = false }
          line = ''; discard = false
        }
      }
      if (terminal) {
        if (!res.destroyed && !res.writableEnded) res.write(Buffer.from(value))
        return { usage, requestId }
      }
      if (res.destroyed || res.writableEnded) throw closedError()
      if (!res.write(Buffer.from(value))) {
        try { await waitForModelDrain(res, lifecycle.signal) }
        catch (error) {
          if (['model_stream_idle_timeout', 'model_duration_timeout'].includes(lifecycle.abortReason)) {
            throw Object.assign(new Error('下游读取超时', { cause: error }), { code: 'MODEL_DOWNSTREAM_STALLED' })
          }
          throw error
        }
      }
    }
    lifecycle.signal.throwIfAborted()
    if (!discard) parse(line + decoder.decode())
    return { usage, requestId }
  } finally {
    if (!upstreamEnded) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
