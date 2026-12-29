// Existing deployment licenses convey cost reporting through the credits capability.
export function billingReportCapabilities(capabilities = []) {
  if (capabilities.some(c=>c.key==='vendor_cost.view')) return capabilities
  const billing=capabilities.find(c=>c.key==='credits.manage')
  return billing ? [...capabilities,{...billing,key:'vendor_cost.view'}] : capabilities
}

export function permissionCapabilityKey(key) {
  return key === 'plugin_market.manage' ? 'curated_skills.distribute' : key
}

// Match route families, never resource IDs: a build named "agent-demo" is still
// an official-build request, not an official-resources request.
export function officialServicePolicy(path) {
  if (/^\/api\/center\/curated-plugins(?:\/|$)/.test(path)) return { audience: 'official-resources', permission: 'curated_skills.distribute' }
  if (path === '/api/center/source-version') return { audience: 'official-updates', permission: null }
  const family = /^\/api\/center\/(curated-skills|curated-mcps|curated-agents)(?:\/|$)/.exec(path)?.[1]
  if (family) {
    const prefix = { 'curated-skills': 'curated_skills', 'curated-mcps': 'curated_mcps', 'curated-agents': 'curated_agents' }[family]
    return { audience: 'official-resources', permission: `${prefix}.${family === 'curated-skills' && /\/(lease|package)$/.test(path) ? 'distribute' : 'view'}` }
  }
  if (path === '/api/center/model-service-config') return { audience: 'official-resources', permission: null }
  const permission = /^\/api\/center\/builds\/[^/]+\/(?:publish|artifacts\/cleanup)$/.test(path) ? 'builds.publish'
    : path === '/api/center/builds' || /^\/api\/center\/builds\/[^/]+\/(?:retry|finish)\/?$/i.test(path) ? 'builds.create'
      : path.startsWith('/api/center/projects/') ? 'projects.manage' : null
  return { audience: 'official-build', permission }
}

export function clientResourcePermission(path) {
  if (/^\/api\/client\/plugin-market(?:\/|$)/.test(path)) return 'curated_skills.distribute'
  const family = /^\/api\/client\/(skill|mcp|agent)-market(?:\/|$)/.exec(path)?.[1]
  return family ? `curated_${{ skill: 'skills', mcp: 'mcps', agent: 'agents' }[family]}.distribute` : null
}
