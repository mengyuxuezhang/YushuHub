import { usageEvent } from './compound-pricing.mjs'
import { resolveResolutionTier } from './image-generation.mjs'

// MiniMax and Doubao 3.0 bill each Han character as two Unicode characters.
export function billableSpeechCharacters(text = '') {
  let count = 0
  for (const character of String(text)) count += /\p{Script=Han}/u.test(character) ? 2 : 1
  return count
}

export const miniMaxBillableCharacters = billableSpeechCharacters

// Existing Desktop versions confirm a per-text-character estimate. Project a
// conservative upper bound and refund unused reservation after actual metering.
export function voicePreviewReservation(text, per1000BillableCharacters) {
  return Math.ceil(Number(per1000BillableCharacters) * 2 * [...String(text).trim()].length / 1000 * 1_000_000) / 1_000_000
}

export function imageUsageEvents(usage = {}) {
  const events = []
  for (const size of Array.isArray(usage.image_sizes) ? usage.image_sizes : []) {
    const resolution = resolveResolutionTier(size)
    if (resolution) events.push(usageEvent('image', 1, { dimensions: { resolution } }))
  }
  return events
}
