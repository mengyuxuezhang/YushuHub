import { navigationSections } from '@/router/navigation'
import type { PermissionItem } from '@/types/organization'

interface MenuPermissionRow {
  path: string
  title: string
  subtitle: string
  accessKeys: string[]
  items: PermissionItem[]
}

export function menuPermissionCatalog(catalog: PermissionItem[], organizationLevel?: number) {
  const available = new Map(catalog
    .filter((item) => !item.officialCenterOnly || organizationLevel === 0)
    .map((item) => [item.key, item]))
  const menuTitlesByKey = new Map<string, string[]>()
  const sections = navigationSections.map((section) => ({
    title: section.title,
    menus: section.items
      .filter((menu) => !menu.officialCenterOnly || organizationLevel === 0)
      .map((menu): MenuPermissionRow => {
        const accessKeys = menu.permissions ?? []
        const items = [...new Set([...accessKeys, ...(menu.actionPermissions ?? [])])]
          .flatMap((key) => {
            const permission = available.get(key)
            if (!permission) return []
            menuTitlesByKey.set(key, [...(menuTitlesByKey.get(key) ?? []), menu.title])
            return [permission]
          })
        return { path: menu.path, title: menu.title, subtitle: menu.subtitle, accessKeys, items }
      }),
  }))
  const otherItems = [...available.values()].filter((item) => !menuTitlesByKey.has(item.key))
  if (otherItems.length) {
    sections.push({
      title: '其他权限',
      menus: [{ path: '', title: '组织接口与兼容权限', subtitle: '', accessKeys: [], items: otherItems }],
    })
  }
  return { sections, menuTitlesByKey }
}

export function filterMenuPermissions(sections: ReturnType<typeof menuPermissionCatalog>['sections'], search: string) {
  const query = search.trim().toLowerCase()
  if (!query) return sections

  const matches = (...values: (string | undefined)[]) => values.join(' ').toLowerCase().includes(query)
  return sections.flatMap((section) => {
    if (matches(section.title)) return [section]
    const menus = section.menus.flatMap((menu) => {
      if (matches(menu.title, menu.subtitle)) return [menu]
      const items = menu.items.filter((item) => matches(item.name, item.key, item.description))
      return items.length ? [{ ...menu, items }] : []
    })
    return menus.length ? [{ ...section, menus }] : []
  })
}
