import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { publicMarketCatalogItems } from './market-catalog-sync.mjs'
import { createMarketImageStorage, readMarketImageResponse } from './market-images.mjs'

test('official catalogs opt into image descriptors and mirror eligible external images', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'market-external-image-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const uploads = path.join(root, 'center')
  const publicBaseUrl = 'https://center.example/admin-prefix'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XWZkAAAAASUVORK5CYII=', 'base64')
  const externalUrl = 'https://images.example/icon.png'
  let externalDownloads = 0
  const center = createMarketImageStorage({
    uploadDir: uploads, publicBaseUrl,
    fetchExternal: async url => {
      externalDownloads += 1
      return url.href === externalUrl ? new Response(png) : new Response('<html>no image</html>')
    },
  })
  const entries = [{ iconUrl: externalUrl }, { iconUrl: '' }, { iconUrl: 'https://images.example/bad' }]
  assert.deepEqual(await publicMarketCatalogItems(entries, 'iconUrl', {}, publicBaseUrl, center), entries)
  assert.equal(externalDownloads, 0)
  const request = { body: { marketImages: true } }
  const revisions = await publicMarketCatalogItems(entries, 'iconUrl', request, publicBaseUrl, center)
  assert.match(revisions[0].marketImage, /^[a-f0-9]{64}\.png$/)
  assert.equal(revisions[1].marketImage, '')
  assert.equal(revisions[2].marketImage, null)
  assert.equal(revisions[0].iconUrl, externalUrl)
  assert.deepEqual(await publicMarketCatalogItems(entries, 'iconUrl', request, publicBaseUrl, center), revisions)
  assert.equal(externalDownloads, 2)

  const downstream = createMarketImageStorage({
    uploadDir: path.join(root, 'downstream'),
    publicBaseUrl: 'https://supplier.example/brand',
    fetchCenterImage: async pathname => {
      assert.equal(pathname, `/uploads/market-assets/${revisions[0].marketImage}`)
      return readFile(path.join(uploads, 'market-assets', revisions[0].marketImage))
    },
  })
  assert.equal(await downstream.sync(revisions[0], 'iconUrl'), `https://supplier.example/brand/uploads/market-assets/${revisions[0].marketImage}`)
  assert.equal(await downstream.sync(revisions[1], 'iconUrl'), '')
  await assert.rejects(downstream.sync(revisions[2], 'iconUrl'), /暂不可用/)
  await assert.rejects(downstream.sync({ ...revisions[0], marketImage: '../bad.png' }, 'iconUrl'), /暂不可用/)
  await assert.rejects(readMarketImageResponse(new Response(Buffer.alloc(3 * 1024 * 1024 + 1))), /3MB/)
})
