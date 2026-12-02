export type PricingGroup = 'text' | 'image' | 'audio' | 'video' | 'vector'
export type ChargePhase = 'request' | 'preview' | 'activation' | 'usage'
export type PricingMeter = 'request' | 'input_tokens' | 'output_tokens' | 'cached_tokens' | 'image' | 'additional_input_images' | 'billable_characters' | 'audio_seconds' | 'video_seconds' | 'vector_inputs' | 'resource_activation'

export interface PricingComponent {
  id?: string
  meter: PricingMeter
  phase: ChargePhase
  unitSize: number
  minimumUnits: number
  rounding: 'none' | 'ceil' | 'floor' | 'nearest'
  dimensions: Record<string, string>
  costAmount: number
  costCurrency: string
  salePoints: number
  pricingCardId?: string
  builtinUnitPriceCny?: number | null
  salePriceCny?: number
  membershipSnapshot?: MembershipPricingSnapshot | null
  status: 'enabled' | 'disabled'
}
export interface MembershipPricingSnapshot {
  cardId: string
  cardName: string
  packageName: string
  price: number
  bonusPoints: number
  durationDays: number
  pointsDurationDays: number
  unitPriceCny: number
}
export interface MembershipPricingOption {
  id: string
  name: string
  status: string
  systemBuiltin: boolean
  package: {
    name: string
    price: number
    bonusPoints: number
    durationDays: number
    pointsDurationDays: number
    originalPrice: number
  }
  unitPriceCny: number | null
  usable: boolean
  reason: string
}
export interface PricingPlan {
  id: string
  providerId: string
  providerName: string
  providerModelId: string
  modelId: string
  displayName: string
  capabilityId: string
  taskType: string
  version: number
  status: 'draft' | 'enabled' | 'disabled'
  consumptionMultiplier: number
  isProtected?: boolean
  components: PricingComponent[]
  updatedAt?: string
}
export interface ModelCapability {
  id: string
  providerModelId: string
  modelId: string
  displayName: string
  providerId: string
  taskType: string
  protocolAdapter: string
  config?: { endpoints?: Record<string, string>; parameters?: Record<string, unknown>; image?: any }
  configRevision: number
  status: 'enabled' | 'disabled'
  isSystem?: boolean
  upstreamAccountId?: string
  connectionRole?: string
  endpointPath?: string
}
export interface ExchangeRate { currency: string; cnyRate: number; updatedAt?: string }
export interface ProtocolDescriptor {
  id: string
  tasks: string[]
  transport: 'http' | 'websocket' | 'sdk'
  executor: 'sync' | 'async_job' | 'stream' | 'session'
  requiresCredential: boolean
  connectionRole: string
  endpoints: { taskType: string; field: string; method: string; template: string }[]
}
