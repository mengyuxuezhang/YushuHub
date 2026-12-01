import { createPinia } from 'pinia'
import { createApp, h, nextTick, ref } from 'vue'
import MenuPermissionPicker from '@/components/organizations/MenuPermissionPicker.vue'
import { navigationSections } from '@/router/navigation'
import { filterMenuPermissions, menuPermissionCatalog } from '@/utils/menu-permissions'
import { togglePermissionGroupSelection } from '@/utils/permission-selection'
import { LOCAL_PERMISSION_CATALOG } from '../../src/config/constants.mjs'
import { flattenPermissionCatalog } from '../../src/services/permission-catalog.mjs'

const catalog = flattenPermissionCatalog(LOCAL_PERMISSION_CATALOG)

describe('menu permission catalog', () => {
  it('follows sidebar order and resolves every menu and action permission in the API catalog', () => {
    const { sections } = menuPermissionCatalog(catalog, 0)
    expect(sections.slice(0, navigationSections.length).map((section) => section.title))
      .toEqual(navigationSections.map((section) => section.title))

    const menus = sections.flatMap((section) => section.menus)
    const navigation = navigationSections.flatMap((section) => section.items)
    expect(menus.filter((menu) => menu.path).map((menu) => menu.path)).toEqual(navigation.map((menu) => menu.path))
    for (const [index, menu] of navigation.entries()) {
      expect(menus[index].items.map((item) => item.key)).toEqual([
        ...(menu.permissions ?? []), ...(menu.actionPermissions ?? []),
      ])
    }
    expect(new Set(menus.flatMap((menu) => menu.items.map((item) => item.key))))
      .toEqual(new Set(catalog.map((item) => item.key)))
  })

  it('keeps shared permissions linked and retains unrelated selections during search-based changes', () => {
    const { sections, menuTitlesByKey } = menuPermissionCatalog(catalog, 1)
    expect(menuTitlesByKey.get('credits.manage')).toEqual(['积分流水', '每日签到'])
    expect(menuTitlesByKey.get('pricing_rules.manage')).toHaveLength(5)

    const [{ menus: [checkIn] }] = filterMenuPermissions(sections, '  每日签到  ')
    expect(checkIn.path).toBe('/daily-check-in')
    const selected = togglePermissionGroupSelection(['organizations.view'], checkIn.items)
    expect(selected).toEqual(['organizations.view', 'credits.manage'])
    expect(togglePermissionGroupSelection(selected, checkIn.items)).toEqual(['organizations.view'])

    const [business] = filterMenuPermissions(sections, 'USER_USAGE.EXPORT')
    expect(business.menus[0].items.map((item) => item.key)).toEqual(['user_usage.export'])
  })

  it('hides the official-only menu and permission from agent organizations', () => {
    const { sections, menuTitlesByKey } = menuPermissionCatalog(catalog, 1)
    expect(filterMenuPermissions(sections, '供应商接入')).toEqual([])
    expect(menuTitlesByKey.has('center_suppliers.manage')).toBe(false)
    expect(sections.flatMap((section) => section.menus.flatMap((menu) => menu.items))
      .some((item) => item.key === 'center_suppliers.manage')).toBe(false)
  })

  it('synchronizes checkboxes for linked menus and keeps selections when searching', async () => {
    const selected = ref(['organizations.view'])
    const root = document.createElement('div')
    document.body.append(root)
    const app = createApp({
      render: () => h(MenuPermissionPicker, {
        catalog,
        modelValue: selected.value,
        'onUpdate:modelValue': (value) => { selected.value = value },
      }),
    })
    app.use(createPinia()).mount(root)
    try {
      const checkboxes = () => [...root.querySelectorAll('input[value="credits.manage"]')]
      const search = root.querySelector('input[type="search"]')
      search.value = '每日签到'
      search.dispatchEvent(new Event('input'))
      await nextTick()

      expect(root.querySelector('details').open).toBe(true)
      expect(checkboxes()).toHaveLength(1)
      checkboxes()[0].click()
      await nextTick()
      expect(selected.value).toEqual(['organizations.view', 'credits.manage'])

      search.value = ''
      search.dispatchEvent(new Event('input'))
      await nextTick()
      expect(checkboxes().map((checkbox) => checkbox.checked)).toEqual([true, true])
    } finally {
      app.unmount()
      root.remove()
    }
  })
})
