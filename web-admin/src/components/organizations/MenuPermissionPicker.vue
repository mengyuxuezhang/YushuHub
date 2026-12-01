<script setup lang="ts">
import { computed, ref } from 'vue'
import { Search } from '@lucide/vue'
import { useAuthStore } from '@/stores/auth'
import type { PermissionItem } from '@/types/organization'
import { filterMenuPermissions, menuPermissionCatalog } from '@/utils/menu-permissions'
import { isPermissionGroupFullySelected, togglePermissionGroupSelection } from '@/utils/permission-selection'

const props = defineProps<{ catalog: PermissionItem[] }>()
const selected = defineModel<string[]>({ required: true })
const auth = useAuthStore()
const search = ref('')
const hasSearch = computed(() => Boolean(search.value.trim()))
const catalog = computed(() => menuPermissionCatalog(props.catalog, auth.user?.organizationContext?.organizationLevel))
const sections = computed(() => filterMenuPermissions(catalog.value.sections, search.value).map((section) => {
  const items = [...new Map(section.menus.flatMap((menu) => menu.items.map((item) => [item.key, item] as const))).values()]
  return {
    ...section,
    items,
    selectedCount: items.filter((item) => selected.value.includes(item.key)).length,
    fullySelected: isPermissionGroupFullySelected(selected.value, items),
  }
}))

function linkedMenus(key: string, title: string) {
  return catalog.value.menuTitlesByKey.get(key)?.filter((name) => name !== title).join('、')
}
</script>

<template>
  <div class="menu-permission-picker">
    <label class="search-control menu-permission-search">
      <Search :size="16" />
      <input v-model="search" type="search" aria-label="搜索菜单或权限" placeholder="搜索菜单、权限名称或说明" />
    </label>
    <p class="menu-permission-note">共用权限的菜单会同步勾选。使用菜单内的操作时，还需具备对应的菜单入口权限。</p>
    <p v-if="!sections.length" class="muted-empty">没有匹配的菜单或权限</p>
    <details v-for="section in sections" :key="section.title" class="menu-permission-section" :open="hasSearch">
      <summary>
        <strong>{{ section.title }}</strong>
        <small v-if="section.items.length">{{ section.selectedCount }}/{{ section.items.length }} 项已选</small>
      </summary>
      <div v-if="section.items.length" class="menu-permission-toolbar">
        <button type="button" class="text-button" @click="selected = togglePermissionGroupSelection(selected, section.items)">
          {{ section.fullySelected ? (hasSearch ? '清空匹配项' : '清空本组') : (hasSearch ? '全选匹配项' : '全选本组') }}
        </button>
      </div>
      <div v-for="menu in section.menus" :key="menu.path" class="menu-permission-row">
        <h4>{{ menu.title }}</h4>
        <p v-if="!menu.items.length" class="menu-permission-note">
          {{ menu.accessKeys.length ? '暂无可配置的权限' : '登录后台后可访问' }}
        </p>
        <p v-else-if="menu.accessKeys.length > 1" class="menu-permission-note">具备任一入口权限即可进入此菜单</p>
        <label v-for="item in menu.items" :key="item.key" class="menu-permission-option">
          <input v-model="selected" type="checkbox" :value="item.key" />
          <span>
            <strong>
              {{ item.name }}
              <small v-if="menu.accessKeys.includes(item.key)" class="menu-permission-access">菜单入口</small>
            </strong>
            <small>{{ item.description || item.key }}</small>
            <small v-if="linkedMenus(item.key, menu.title)" class="menu-permission-linked">也适用于 {{ linkedMenus(item.key, menu.title) }}</small>
          </span>
        </label>
      </div>
    </details>
  </div>
</template>
