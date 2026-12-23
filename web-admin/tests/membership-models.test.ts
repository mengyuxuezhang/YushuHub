import { createPinia } from 'pinia'
import { createApp, h, nextTick } from 'vue'
import * as api from '@/api/business-operations'
import { ApiError } from '@/api/client'
import BusinessOverlays from '@/components/business/BusinessOverlays.vue'
import { useBusinessOperations } from '@/composables/business/useBusinessOperations'
import { useFeedbackStore } from '@/stores/feedback'

const card = { id: 'vip', name: 'VIP', allowedModelIds: ['first', 'second'] }
const first = { id: 'first', displayName: 'First', providerName: 'Vendor' }
const second = { id: 'second', displayName: 'Second', providerName: 'Vendor' }
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }

function mountDrawer() {
  vi.spyOn(api, 'listMembershipCards').mockResolvedValue([card])
  const list = vi.spyOn(api, 'listMembershipModels')
  const save = vi.spyOn(api, 'saveMembershipCard').mockResolvedValue({})
  const host = document.createElement('div')
  let b!: ReturnType<typeof useBusinessOperations>
  const app = createApp({
    setup() {
      b = useBusinessOperations('memberships')
      return () => h(BusinessOverlays, { section: 'memberships', b })
    },
  })
  const pinia = createPinia()
  app.use(pinia)
  app.mount(host)
  onTestFinished(() => app.unmount())
  const submit = () => host.querySelector<HTMLButtonElement>('.drawer-footer button')!
  const refresh = () => host.querySelector<HTMLButtonElement>('.section-heading button')!.click()
  return { b, host, list, save, submit, refresh, feedback: useFeedbackStore(pinia) }
}

it('reloads on create, edit and manual refresh and submits only selectable models', async () => {
  const { b, host, list, save, refresh } = mountDrawer()
  expect(list).not.toHaveBeenCalled()
  list.mockResolvedValueOnce([first]).mockResolvedValueOnce([first, second]).mockResolvedValueOnce([second])
  b.openCreate()
  await settle()
  expect(host.textContent).toContain('First')
  b.drawerOpen.value = false
  b.openEdit(card)
  await settle()
  expect(host.querySelectorAll('input:checked')).toHaveLength(2)
  refresh()
  await settle()
  expect(host.textContent).not.toContain('First')
  expect(host.querySelector<HTMLInputElement>('input:checked')?.value).toBe('second')
  expect(host.textContent).toContain('有 1 个当前不可用')
  await b.save()
  expect(save.mock.calls[0][0].modelIds).toEqual(['second'])
  expect(save.mock.calls[0][0]).not.toHaveProperty('allowedModelIds')
})

it('blocks saving on failure, ignores late results and lets an empty list be retried', async () => {
  const { b, host, list, save, submit, refresh } = mountDrawer()
  let finish!: (value: typeof first[]) => void
  list.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockRejectedValueOnce(new Error('网络中断')).mockResolvedValueOnce([]).mockResolvedValueOnce([second])
  b.openCreate()
  await nextTick()
  expect(submit().disabled).toBe(true)
  b.drawerOpen.value = false
  b.openEdit(card)
  await settle()
  finish([first])
  await settle()
  expect(host.textContent).toContain('模型加载失败')
  expect(host.textContent).not.toContain('First')
  expect(submit().disabled).toBe(true)
  await b.save()
  expect(save).not.toHaveBeenCalled()
  refresh()
  await settle()
  expect(host.textContent).toContain('暂无可用模型')
  refresh()
  await settle()
  expect(host.querySelector<HTMLInputElement>('input:checked')?.value).toBe('second')
  expect(submit().disabled).toBe(false)
})

it('reloads after a save conflict and never silently converts a restricted card to unrestricted', async () => {
  const { b, list, save, feedback, host } = mountDrawer()
  list.mockResolvedValueOnce([first, second]).mockResolvedValueOnce([])
  save.mockRejectedValueOnce(new ApiError('已停用', 409))
  b.openEdit(card)
  await settle()
  await b.save()
  expect(host.textContent).toContain('模型配置已变更')
  expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
  const cancel = b.save()
  expect(feedback.confirmOptions?.confirmText).toBe('解除限制并保存')
  feedback.resolveConfirm(false)
  await cancel
  expect(save).toHaveBeenCalledTimes(1)
  const confirm = b.save()
  feedback.resolveConfirm(true)
  await confirm
  expect(save.mock.calls[1][0].modelIds).toEqual([])
})
