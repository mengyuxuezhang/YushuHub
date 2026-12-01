import { requireAuth, requireClientAuth, requirePermission } from '../middleware/auth.mjs'
import { claimDailyCheckIn, getDailyCheckInConfig, getDailyCheckInStatus, saveDailyCheckInConfig } from '../services/daily-check-in.mjs'

export function registerDailyCheckInRoutes(app) {
  const admin = [requireAuth, requirePermission('credits.manage', '每日签到'), (req, res, next) => {
    if (!req.organizationContext?.organizationId) {
      res.status(403).json({ success: false, error: '当前账号没有可管理的组织' })
      return
    }
    next()
  }]
  const configUrl = '/api/daily-check-in/settings'
  const statusUrl = '/api/client/credits/daily-check-in'

  function handle(operation) {
    return async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store')
      try {
        res.json({ success: true, data: await operation(req) })
      } catch (error) {
        if (error.statusCode === 401) {
          res.status(401).json({ success: false, code: 'ADMIN_AUTH_REQUIRED', error: '未登录或账号已停用' })
          return
        }
        next(error)
      }
    }
  }

  app.get(configUrl, ...admin, handle(req => getDailyCheckInConfig(req.organizationContext.organizationId)))
  app.post(configUrl, ...admin, (req, res, next) => {
    const { enabled, rewardPoints } = req.body || {}
    if (typeof enabled !== 'boolean' || !Number.isInteger(rewardPoints) || rewardPoints < 1 || rewardPoints > 10000) {
      res.status(400).json({ success: false, error: '每日奖励需要填写 1 至 10000 的整数积分' })
      return
    }
    next()
  }, handle(req => saveDailyCheckInConfig(req.organizationContext.organizationId, req.body)))

  app.get(statusUrl, requireClientAuth, handle(req => getDailyCheckInStatus(req.clientUser.organizationId, req.clientUser.id)))
  app.post(statusUrl, requireClientAuth, handle(req => claimDailyCheckIn(req.clientUser.id)))
}
