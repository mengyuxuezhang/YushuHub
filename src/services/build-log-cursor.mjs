import { createHash } from 'node:crypto'
import { redactPublicBuildLog } from '../utils/build-log-redaction.mjs'

const anchorSize = 256
const hash = (text) => createHash('sha256').update(text, 'utf16le').digest('base64url')

function fingerprint(text, from, to) {
  let value = 0
  for (let index = from; index < to; index++) {
    value = (Math.imul(value, 31) + text.charCodeAt(index)) >>> 0
  }
  return value
}

// The saved log is a sliding window. Find the previous tail even after
// MySQL has dropped older characters, and reset on ambiguous matches.
function findPreviousTail(text, length, expectedFingerprint, expectedHash) {
  const size = Math.min(length, anchorSize)
  if (size === 0 || text.length < size) return null
  let leadingFactor = 1
  for (let index = 1; index < size; index++) leadingFactor = Math.imul(leadingFactor, 31)
  let value = fingerprint(text, 0, size)
  let match = null
  // Rollover moves the old tail left and leaves new characters after it.
  const lastEnd = Math.min(length, text.length) - 1
  for (let end = size; end <= lastEnd; end++) {
    if (value === expectedFingerprint && hash(text.slice(end - size, end)) === expectedHash) {
      if (match !== null) return null
      match = end
    }
    if (end < lastEnd) {
      value = (Math.imul(value - Math.imul(text.charCodeAt(end - size), leadingFactor), 31) + text.charCodeAt(end)) >>> 0
    }
  }
  return match
}

export function buildLogUpdate(row, buildId, cursor) {
  const text = redactPublicBuildLog(row.log)
  const generation = hash(JSON.stringify([buildId, row.started_at])).slice(0, 16)
  const saved = typeof cursor === 'string' && cursor.length <= 130
    ? /^([\w-]{16})\.(\d{1,6})\.([\w-]{43})\.(\d{1,10})\.([\w-]{43})$/.exec(cursor)
    : null
  const bodyHash = hash(text)
  const start = Math.max(0, text.length - anchorSize)
  const nextCursor = [generation, text.length, bodyHash, fingerprint(text, start, text.length), hash(text.slice(start))].join('.')
  let offset = null
  if (saved?.[1] === generation) {
    const length = Number(saved[2])
    if (length === text.length && saved[3] === bodyHash) offset = length
    else if (length < text.length && hash(text.slice(0, length)) === saved[3]) offset = length
    else offset = findPreviousTail(text, length, Number(saved[4]), saved[5])
  }
  return { cursor: nextCursor, text: text.slice(offset ?? 0), reset: offset === null, length: text.length }
}
