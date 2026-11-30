import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import multer from 'multer'
import { requireClientAuth } from '../middleware/auth.mjs'

const route = '/api/client/digital-human'
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 2, fieldSize: 400 } })
const voiceIdPattern = /^mock-[0-9a-f-]{36}$/

export function registerDigitalHumanMediaRoutes(app, { mockDirectory, authenticate = requireClientAuth } = {}) {
  // Mock responses are enabled only by an explicit server-side fixture directory.
  const voices = new Map()
  const mockEnabled = Boolean(mockDirectory && path.isAbsolute(mockDirectory))
  const unavailable = res => res.status(409).json({ success: false, error: '数字人模拟服务未启用' })
  const scopeOf = req => String(req.clientUser?.id ?? '')
  const list = req => voices.get(scopeOf(req)) ?? []
  const ready = (req, res, next) => mockEnabled && scopeOf(req) ? next() : unavailable(res)
  app.get(route, authenticate, (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({ success: true, data: { mode: mockEnabled ? 'mock' : 'disabled', voices: list(req) } })
  })
  app.post(`${route}/clone`, authenticate, ready, (req, res, next) => {
    upload.single('audio')(req, res, error => {
      if (error) return res.status(400).json({ success: false, error: '需上传一份 20 MB 以内的录音' })
      next()
    })
  }, (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    if (!name || name.length > 80 || req.body?.consent !== 'true' || !req.file?.size) {
      return res.status(400).json({ success: false, error: '填写名称、选择录音并确认使用授权' })
    }
    const previous = list(req)
    if (previous.length >= 20 || (!voices.has(scopeOf(req)) && voices.size >= 100)) return unavailable(res)
    const voice = { id: `mock-${randomUUID()}`, name }
    voices.set(scopeOf(req), [...previous, voice])
    res.json({ success: true, data: voice })
  })
  async function replyFixture(res, name, mimeType, maxBytes) {
    try {
      const file = path.join(mockDirectory, name)
      const info = await stat(file)
      if (!info.isFile() || !info.size || info.size > maxBytes) throw new Error('INVALID_FIXTURE')
      const bytes = await readFile(file)
      if (bytes.length > maxBytes) throw new Error('INVALID_FIXTURE')
      res.setHeader('Cache-Control', 'private, no-store')
      res.type(mimeType).send(bytes)
    } catch { unavailable(res) }
  }
  app.get(`${route}/sample`, authenticate, ready, (_req, res) =>
    replyFixture(res, 'avatar.mp4', 'video/mp4', 40 * 1024 * 1024))
  app.post(`${route}/speech`, authenticate, ready, (req, res) => {
    const { text, voiceId, speed } = req.body ?? {}
    if (typeof text !== 'string' || !text.trim() || text.length > 600 || !Number.isFinite(speed) || speed <= 0 ||
      (voiceId !== 'likeadmin-default' && (!voiceIdPattern.test(voiceId) || !list(req).some(voice => voice.id === voiceId)))) {
      return res.status(400).json({ success: false, error: '配音文案或模拟音色不可用' })
    }
    return replyFixture(res, 'speech.mp3', 'audio/mpeg', 20 * 1024 * 1024)
  })
}
