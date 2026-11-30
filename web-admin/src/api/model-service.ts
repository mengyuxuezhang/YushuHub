import { api } from './client'
import type { KeyVoiceResource, VoiceDeletionResult } from '@/types/model-service'
import type { ModelKeyUsageRecord, ModelPricingRule, ModelProvider, ModelProviderKey, ModelTestResult, ModelUpstreamAccount, ProviderModel, VoiceConfiguration } from '@/types/model-service'

const json = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) })
export const listModelProviders = () => api<ModelProvider[]>('/api/model-providers')
export const saveModelProvider = (input: Partial<ModelProvider>) => api<ModelProvider>('/api/model-providers', json(input))
export const disableModelProvider = (id: string) => api<ModelProvider>(`/api/model-providers/${encodeURIComponent(id)}`, { method: 'DELETE' })
export const enableModelProvider = (id: string) => api<ModelProvider>(`/api/model-providers/${encodeURIComponent(id)}/enable`, { method: 'POST' })
export const deleteModelProvider = (id: string) => api<{ id: string; deleted: boolean }>(`/api/model-providers/${encodeURIComponent(id)}/delete`, { method: 'DELETE' })
export const listModelKeys = () => api<ModelProviderKey[]>('/api/model-provider-keys')
export const listKeyVoices = (id: string) => api<KeyVoiceResource[]>(`/api/model-provider-keys/${encodeURIComponent(id)}/voices`)
export const deleteKeyVoice = (id: string, voiceId: string, idempotencyKey: string) => api<VoiceDeletionResult>(`/api/model-provider-keys/${encodeURIComponent(id)}/voices/delete`, json({ voiceId, idempotencyKey }))
export const listUpstreamAccounts = () => api<ModelUpstreamAccount[]>('/api/model-upstream-accounts')
export const saveUpstreamAccount = (input: Partial<ModelUpstreamAccount>) => api<ModelUpstreamAccount>('/api/model-upstream-accounts', json(input))
export const deleteUpstreamAccount = (id: string) => api<{ id: string; deleted: boolean }>(`/api/model-upstream-accounts/${encodeURIComponent(id)}`, { method: 'DELETE' })
export const saveModelKey = (providerId: string, input: Record<string, unknown>) => api<ModelProviderKey>(`/api/model-providers/${encodeURIComponent(providerId)}/keys`, json(input))
export const disableModelKey = (id: string) => api<ModelProviderKey>(`/api/model-provider-keys/${encodeURIComponent(id)}`, { method: 'DELETE' })
export const deleteModelKey = (id: string) => api<{ id: string; deleted: boolean }>(`/api/model-provider-keys/${encodeURIComponent(id)}/delete`, { method: 'DELETE' })
export const listModelKeyUsage = (id: string, page = 1, pageSize = 20) => api<{ items: ModelKeyUsageRecord[]; total: number; page: number; pageSize: number; totalPages: number }>(`/api/model-provider-keys/${encodeURIComponent(id)}/usage?page=${page}&pageSize=${pageSize}`)
export const listProviderModels = () => api<ProviderModel[]>('/api/provider-models')
export const saveProviderModel = (input: Partial<ProviderModel>) => api<ProviderModel>('/api/provider-models', json(input))
export const testProviderModel = (input: Partial<ProviderModel>) => api<ModelTestResult>('/api/provider-models/test', json(input))
export const disableProviderModel = (id: string) => api<ProviderModel>(`/api/provider-models/${encodeURIComponent(id)}`, { method: 'DELETE' })
export const enableProviderModel = (id: string) => api<ProviderModel>(`/api/provider-models/${encodeURIComponent(id)}/enable`, { method: 'POST' })
export const deleteProviderModel = (id: string) => api<{ id: string; deleted: boolean }>(`/api/provider-models/${encodeURIComponent(id)}/delete`, { method: 'DELETE' })
export const listPricingRules = () => api<ModelPricingRule[]>('/api/model-pricing-rules')
export const savePricingRule = (input: Partial<ModelPricingRule>) => api<ModelPricingRule>('/api/model-pricing-rules', json(input))
export const disablePricingRule = (id: string) => api<ModelPricingRule>(`/api/model-pricing-rules/${encodeURIComponent(id)}`, { method: 'DELETE' })
export const enablePricingRule = (id: string) => api<ModelPricingRule>(`/api/model-pricing-rules/${encodeURIComponent(id)}/enable`, { method: 'POST' })
export const deletePricingRule = (id: string) => api<{ id: string; deleted: boolean }>(`/api/model-pricing-rules/${encodeURIComponent(id)}/delete`, { method: 'DELETE' })
export const syncModelService = (scope: string) => api<unknown>('/api/model-service/sync', json({ scope }))
export const getVoiceConfiguration = () => api<VoiceConfiguration>('/api/voice-configuration')
export const createVoiceAccount = (input: { providerId: string; name: string; region?: string }) => api<{ id: string }>('/api/voice-configuration/accounts', json(input))
export const addVoiceKey = (accountId: string, input: { key: string; confirmSameAccount: boolean }) => api<{ id: string; keyPreview: string }>(`/api/voice-configuration/accounts/${encodeURIComponent(accountId)}/keys`, json(input))
export const configureVoiceModel = (input: Record<string, unknown>) => api<{ id: string }>('/api/voice-configuration/models', json(input))

export interface LikeAdminConfiguration {
  enabled: boolean
  configured: boolean
  clone: number
  speech: number
  avatar: number
}

export const getLikeAdminConfiguration = () => api<LikeAdminConfiguration>('/api/likeadmin-configuration')
export const saveLikeAdminConfiguration = (input: Omit<LikeAdminConfiguration, 'configured'> & { key?: string }) =>
  api<LikeAdminConfiguration>('/api/likeadmin-configuration', json(input))
