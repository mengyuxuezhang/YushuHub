import type { PricingComponent, PricingGroup, PricingMeter } from '@/types/pricing-center'
export const labels: Record<PricingGroup, { title: string; description: string; tasks: string[] }> = {
  text: { title: '文本与搜索', description: '按输入、输出、缓存 Token 或请求次数组合计费。', tasks: ['chat', 'web_search'] },
  image: { title: '图片', description: '按次、按分辨率或按 Token 计费，模型规格在模型目录配置。', tasks: ['image_generation', 'image_edit'] },
  audio: { title: '语音与音频', description: '支持试听、首次启用、字符和音频时长计费。', tasks: ['speech_synthesis', 'speech_recognition'] },
  video: { title: '视频', description: '配置 LikeAdmin 数字人生成的每秒成本与售价，按驱动音频时长计费。', tasks: ['video_generation'] },
  vector: { title: '向量与重排', description: '向量和重排模型能力正在开发。', tasks: ['embedding', 'rerank'] },
}
export const meterLabels: Record<PricingMeter, string> = { request: '请求次数', input_tokens: '输入 Token', output_tokens: '输出 Token', cached_tokens: '缓存 Token', image: '输出图片', additional_input_images: '历史参考图计费', billable_characters: '可计费字符', audio_seconds: '音频秒数', video_seconds: '视频秒数', vector_inputs: '向量条数', resource_activation: '资源首次启用' }

export function unitLabel(item: PricingComponent) {
  if (['input_tokens', 'output_tokens', 'cached_tokens'].includes(item.meter)) return '每百万 Token'
  if (item.meter === 'billable_characters') return '每千计费字符'
  if (item.meter === 'audio_seconds') return item.unitSize === 1 ? '每秒' : '每分钟'
  if (item.meter === 'image') return '每张'
  if (item.meter === 'additional_input_images') return '每张额外参考图'
  if (item.meter === 'resource_activation' || item.meter === 'request') return '每次'
  return '每单位'
}
