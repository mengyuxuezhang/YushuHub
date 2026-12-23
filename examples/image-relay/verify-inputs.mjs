import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { hash, ImageStore, split, restore } from './codec.mjs'
const dir = process.argv[2]
if (!dir) throw Error('Supply the approved synthetic image directory')
const images = Array.from({ length: 12 }, (_, i) =>
  readFileSync(join(dir, 'p' + String(i + 1).padStart(2, '0') + '.png')),
)
const request = Buffer.from(
  JSON.stringify({
    model: 'sample',
    messages: [
      {
        role: 'user',
        content: images.map((b) => ({
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,' + b.toString('base64') },
        })),
      },
    ],
  }),
)
const { ids, imgs, parts, sha } = split(request, 'sample')
assert.equal(imgs.size, 12)
const cache = new ImageStore(128 * 1024 * 1024),
  actual = Date.now
const hour = 3600000
let t = actual()
Date.now = () => t
try {
  for (const [step, expected] of [
    [0, 0],
    [5 * hour, 12],
    [2 * hour, 12],
    [6 * hour, 0],
    [1, 12],
  ]) {
    t += step
    const missing = ids.filter((id) => !cache.get('fixture', id))
    const hits = 12 - missing.length
    assert.equal(hits, expected)
    const sent = Object.fromEntries(missing.map((id) => [id, imgs.get(id)]))
    const result = restore({ ids, parts, sha, images: sent }, cache, 'fixture', 'sample')
    assert.equal(hash(result.buf), sha)
    assert(result.buf.equals(request))
    console.log(
      'PASS elapsed since last hit (ms)',
      step,
      'hits',
      hits,
      'sent',
      missing.length,
      'identical',
      result.buf.equals(request),
    )
  }
} finally {
  Date.now = actual
}
