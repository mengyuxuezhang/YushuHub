import { existsSync, readFileSync } from 'node:fs'
import { relayClient } from './cloud.mjs'

// One adapter per process. An operator controls the gate; health alone never enables it.
export function createRelayAdapter(file, log = (e) => console.log('RELAY ' + JSON.stringify(e))) {
  const direct = (_req, _context, url, init) => fetch(url, init)
  const disabled = { request: direct, close() {}, state: () => 'disabled' }
  if (!file) return disabled
  let cfg, client
  try {
    cfg = JSON.parse(readFileSync(file, 'utf8'))
    if (cfg.localTest || cfg.mode !== 'per-request') throw Error()
    client = relayClient(cfg, log)
  } catch {
    log({ event: 'config_unavailable' })
    return disabled
  }
  let status = 'initial',
    ok = 0,
    checking = false,
    lastCheck = 0,
    closed = false
  const enabled = () => !closed && existsSync(cfg.gate) && !existsSync(cfg.pause)
  const ready = () => enabled() && ok >= 2 && Date.now() - lastCheck < 20000
  async function check() {
    if (checking || closed) return
    checking = true
    try {
      const next = enabled() ? await client.ready() : 'disabled'
      lastCheck = Date.now()
      ok = next === 'ok' ? Math.min(2, ok + 1) : 0
      if (next !== status) {
        status = next
        log({ event: 'health', status })
      }
    } finally {
      checking = false
    }
  }
  const timer = setInterval(check, 5000)
  timer.unref()
  void check()
  return {
    request(req, context, url, init) {
      if (!ready()) return direct(req, context, url, init)
      // Never catch a possibly dispatched request and send it a second time.
      return client.request(req, context, url, init)
    },
    close() {
      closed = true
      clearInterval(timer)
    },
    state: () => (ready() ? 'ready' : status === 'ok' ? 'checking' : status),
  }
}
