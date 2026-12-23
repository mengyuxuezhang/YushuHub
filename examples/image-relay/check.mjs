import { config } from './http.mjs'
import { health } from './transport.mjs'
try {
  const cfg = await config(process.argv[2])
  if (!cfg.edge) {
    cfg.edge = 'http://127.0.0.1:' + cfg.port + cfg.path
    cfg.localTest = true
  }
  await health(cfg, AbortSignal.timeout(6500))
  console.log('ready')
  process.exit(0)
} catch {
  console.log('not ready')
  process.exit(1)
}
