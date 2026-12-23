import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { health } from './transport.mjs'
import { relayClient } from './cloud.mjs'
import { createRelayAdapter } from './adapter.mjs'
import { IMAGE_TTL_MS } from './codec.mjs'
const script = (name) => fileURLToPath(new URL(name, import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'relay-smoke-'))
let proc
try {
  const folder = join(dir, 'keys')
  const edgeFile = join(folder, 'edge.json')
  const endpoint = 'https://provider.example/v1/chat/completions'
  execFileSync(process.execPath, [script('./init.mjs'), folder, 'https://relay.example/relay/call', endpoint])
  const cfg = JSON.parse(await readFile(join(folder, 'manager.json'), 'utf8'))
  const edge = JSON.parse(await readFile(edgeFile, 'utf8'))
  assert.equal(edge.ttl, IMAGE_TTL_MS)
  assert.equal(cfg.routeId, edge.routeId)
  assert.throws(() => relayClient({ ...cfg, allowedEndpoints: [] }))
  assert.throws(() => relayClient({ ...cfg, secret: cfg.payloadKey }))
  const relay = relayClient(cfg)
  assert.equal(createRelayAdapter().state(), 'disabled')
  const events = []
  const adapter = createRelayAdapter(join(folder, 'manager.json'), (e) => events.push(e))
  assert.equal(adapter.state(), 'disabled')
  assert.equal(events[0].status, 'disabled')
  adapter.close()
  const fetchBefore = globalThis.fetch
  const requests = []
  try {
    globalThis.fetch = async (url, init) => {
      requests.push(url)
      return Response.json({ ok: true })
    }
    const req = {
      headers: { 'x-agent-session-id': 'fixture', 'x-agent-client-platform': 'desktop' },
      clientUser: { id: 'user' },
    }
    const ctx = { model: { modelType: 'text', modelId: 'model' }, provider: { id: 'fixture' } }
    const init = {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'model',
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(1200) } }],
          },
        ],
      }),
    }
    await relay.request(req, ctx, endpoint, init)
    await relay.request(req, ctx, 'https://other.example/v1/chat/completions', init)
    assert.equal(requests.length, 2)
  } finally {
    globalThis.fetch = fetchBefore
  }
  // Port 0 allocates an isolated loopback socket. No external requests.
  const { writeFile } = await import('node:fs/promises')
  await writeFile(edgeFile, JSON.stringify({ ...edge, port: 0 }))
  proc = spawn(process.execPath, [script('./edge.mjs'), edgeFile], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(proc.stdout, 'data', { signal: AbortSignal.timeout(5000) })
  const port = Number(String(line).trim().split(' ').at(-1))
  assert(Number.isInteger(port) && port > 0)
  assert(
    await health(
      { ...cfg, localTest: true, edge: 'http://127.0.0.1:' + port + edge.path },
      AbortSignal.timeout(2000),
    ),
  )
  console.log('PASS private config generation, closed gate, loopback health')
} finally {
  if (proc && proc.exitCode === null) {
    const closed = once(proc, 'exit')
    proc.kill()
    await closed
  }
  await rm(dir, { recursive: true, force: true })
}
