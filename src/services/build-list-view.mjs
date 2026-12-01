// Legacy lists retain logs. The summary view reads logs separately.
// Keep the original records intact for builds, retries and legacy API consumers.
export function compactBuildList(result, { includeLog = true } = {}) {
  const compact = ({ log, ...build }) => ({
    ...build,
    ...(includeLog ? { log } : {}),
    brand: build.brand ? { clientMode: 'personal' } : null,
  })
  return Array.isArray(result)
    ? result.map(compact)
    : { ...result, items: result.items.map(compact) }
}
