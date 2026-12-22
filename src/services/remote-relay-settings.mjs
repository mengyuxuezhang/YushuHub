// The relay itself is single-process. Read once at startup instead of querying
// the platform settings (including unrelated secrets) on every device poll.
export function createRemoteRelaySettings({ database, relay, initial = process.env.CLIENT_REMOTE_RELAY_ENABLED }) {
  let enabled = false
  let pending = Promise.resolve()
  return {
    get enabled() { return enabled },
    async load() {
      const [rows] = await database().query("SELECT client_remote_relay_enabled FROM ai_platform_settings WHERE id = 'platform' LIMIT 1")
      const saved = rows[0]?.client_remote_relay_enabled
      enabled = saved == null ? (initial == null || initial.trim() === '' || initial.trim() === '1') : Number(saved) === 1
    },
    async save(value) {
      if (typeof value !== 'boolean') throw new TypeError('远程协作状态必须为布尔值')
      const write = pending.then(async () => {
        await database().query(
          `INSERT INTO ai_platform_settings (id, client_remote_relay_enabled) VALUES ('platform', ?)
           ON DUPLICATE KEY UPDATE client_remote_relay_enabled = VALUES(client_remote_relay_enabled)`,
          [value ? 1 : 0],
        )
        enabled = value
        if (!enabled) relay.suspend()
        return { enabled }
      })
      pending = write.catch(() => {})
      return write
    },
  }
}
