import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import multer from 'multer'
import { requestLedgerSource } from '../services/credit-ledger-source.mjs'
import { requireAuth, requireModelServiceManager, requirePermission, requireClientAuth } from '../middleware/auth.mjs'

const route = '/api/client/digital-human'
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 5, fieldSize: 400 } })
const voiceIdPattern = /^mock-[0-9a-f-]{36}$/

export function registerDigitalHumanMediaRoutes(app, { mockDirectory, live, authenticate = requireClientAuth } = {}) {
  // Mock responses are enabled only by an explicit server-side fixture directory.
  const voices = new Map()
  const mockEnabled = Boolean(mockDirectory && path.isAbsolute(mockDirectory))
  const unavailable = res => res.status(409).json({ success: false, error: '数字人模拟服务未启用' })
  const scopeOf = req => String(req.clientUser?.id ?? '')
  const list = req => voices.get(scopeOf(req)) ?? []
  const clientUser = req => ({ ...req.clientUser, ledgerClientSource: requestLedgerSource(req.headers) })
  const guarded = handler => async (req,res) => {
    res.setHeader('Cache-Control','private, no-store')
    try { await handler(req,res) }
    catch (error) {
      const code = /^[A-Z_]{3,80}$/.test(error.code || '') ? error.code : 'LIKEADMIN_UNAVAILABLE'
      res.status(error.statusCode || 409).json({ success:false, code, error: code })
    }
  }
  const value = (res, data) => res.json({ success:true, data })
  const adminActor = req => {
    const organizationId = req.user?.organizationContext?.organizationId
    if (!organizationId) throw Object.assign(new Error('LIKEADMIN_FORBIDDEN'), { code:'LIKEADMIN_FORBIDDEN',statusCode:403 })
    return { organizationId }
  }
  if (live) {
    const admin = [requireAuth,requireModelServiceManager,requirePermission('model_keys.manage'),requirePermission('pricing_rules.manage')]
    app.get('/api/likeadmin-configuration',...admin,guarded(async (req,res) => value(res,await live.settings(adminActor(req)))))
    app.post('/api/likeadmin-configuration',...admin,guarded(async (req,res) => value(res,await live.configure(adminActor(req),req.body))))
    const media = multer({storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024,files:2,fields:5,fieldSize:400}})
    const avatarUpload = media.fields([{name:'image',maxCount:1},{name:'audio',maxCount:1}])
    app.post(`${route}/avatar`,authenticate,(_req,res,next) => mockEnabled ? unavailable(res) : next(),(req,res,next) => avatarUpload(req,res,error => {
      if (error) return res.status(400).json({success:false,code:'LIKEADMIN_INPUT_INVALID',error:'上传的照片或音频超出限制'})
      next()
    }),guarded(async (req,res) => {
      if (req.body?.consent !== 'true' || !req.body?.confirmedPoints) throw Object.assign(new Error('LIKEADMIN_INPUT_INVALID'),{code:'LIKEADMIN_INPUT_INVALID',statusCode:400})
      value(res,await live.avatar(clientUser(req),{id:req.body.id,projectId:req.body.projectId,confirmedPoints:Number(req.body.confirmedPoints),image:req.files?.image?.[0]?.buffer,audio:req.files?.audio?.[0]?.buffer}))
    }))
    app.get(`${route}/projects/:projectId`,authenticate,guarded(async (req,res) => value(res,await live.history(clientUser(req),req.params.projectId))))
    app.get(`${route}/avatar/:id`,authenticate,guarded(async (req,res) => res.type('video/mp4').send(await live.avatarFile(clientUser(req),req.params.id))))
  }
  const useLive = () => Boolean(live && !mockEnabled)
  const ready = (req, res, next) => (mockEnabled || live) && scopeOf(req) ? next() : unavailable(res)
  app.get(route, authenticate, guarded(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    value(res,useLive() ? await live.clientStatus(clientUser(req)) : { mode:mockEnabled ? 'mock' : 'disabled',voices:list(req) })
  }))
  app.post(`${route}/clone`, authenticate, ready, (req, res, next) => {
    upload.single('audio')(req, res, error => {
      if (error) return res.status(400).json({ success: false, error: '需上传一份 20 MB 以内的录音' })
      next()
    })
  }, guarded(async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    if (!name || name.length > 80 || req.body?.consent !== 'true' || !req.file?.size) {
      return res.status(400).json({ success: false, error: '填写名称、选择录音并确认使用授权' })
    }
    if (useLive()) {
      if (!req.body.confirmedPoints) throw Object.assign(new Error('LIKEADMIN_INPUT_INVALID'),{code:'LIKEADMIN_INPUT_INVALID',statusCode:400})
      return value(res,await live.clone(clientUser(req),{ id:req.body.id,name,confirmedPoints:Number(req.body.confirmedPoints),audio:req.file.buffer }))
    }
    const previous = list(req)
    if (previous.length >= 20 || (!voices.has(scopeOf(req)) && voices.size >= 100)) return unavailable(res)
    const voice = { id: `mock-${randomUUID()}`, name }
    voices.set(scopeOf(req), [...previous, voice])
    res.json({ success: true, data: voice })
  }))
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
    mockEnabled ? replyFixture(res, 'avatar.mp4', 'video/mp4', 40 * 1024 * 1024) : unavailable(res))
  app.post(`${route}/speech`, authenticate, ready, guarded(async (req, res) => {
    if (useLive()) return res.type('audio/mpeg').send(await live.speech(clientUser(req),req.body || {}))
    const { text, voiceId, speed } = req.body ?? {}
    if (typeof text !== 'string' || !text.trim() || text.length > 600 || !Number.isFinite(speed) || speed <= 0 ||
      (voiceId !== 'likeadmin-default' && (!voiceIdPattern.test(voiceId) || !list(req).some(voice => voice.id === voiceId)))) {
      return res.status(400).json({ success: false, error: '配音文案或模拟音色不可用' })
    }
    return replyFixture(res, 'speech.mp3', 'audio/mpeg', 20 * 1024 * 1024)
  }))
}
