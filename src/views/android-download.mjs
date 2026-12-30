import { readFileSync } from 'node:fs'
import qrcode from 'qrcode-generator'

const styles = readFileSync(new URL('./android-download.css', import.meta.url), 'utf8')
const landscape = readFileSync(new URL('./android-landscape.svg', import.meta.url), 'utf8')
const qrImages = new Map()

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
))

// Only encode the configured public site, never a request header or a private storage URL.
function scanCode(base, adminBaseUrl) {
  if (!adminBaseUrl) return ''
  const url = new URL(`${base}/file`, adminBaseUrl)
  if (url.protocol !== 'https:' || url.username || url.password) return ''
  if (!qrImages.has(url.href)) {
    const qr = qrcode(0, 'M')
    qr.addData(url.href)
    qr.make()
    if (qrImages.size >= 64) qrImages.delete(qrImages.keys().next().value)
    qrImages.set(url.href, qr.createDataURL(4))
  }
  return `<figure><img width="144" height="144" src="${qrImages.get(url.href)}" alt="本页下载二维码">
    <figcaption>手机扫码下载</figcaption></figure>`
}

function appIcon(value, adminBaseUrl) {
  if (value && adminBaseUrl) {
    try {
      const url = new URL(value, adminBaseUrl)
      if (url.origin === new URL(adminBaseUrl).origin && url.pathname.startsWith('/uploads/')) {
        return `<img class="app-icon" src="${escapeHtml(url.pathname + url.search)}" alt="Android">`
      }
    } catch { /* Older projects may have an invalid icon URL. */ }
  }
  return `<svg class="app-icon" aria-hidden="true" viewBox="0 0 80 80">
    <rect width="80" height="80" rx="18" fill="#073f3a"/>
    <path d="M11 56a29 29 0 0 1 58 0Z" fill="#92efb4"/>
    <path d="m25 33-6-11m36 11 6-11" stroke="#92efb4" stroke-width="3" stroke-linecap="round"/>
    <g fill="#073f3a"><circle cx="27" cy="44" r="3.2"/><circle cx="53" cy="44" r="3.2"/></g>
  </svg>`
}

function packageSize(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

function page(title, content) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#eef8f6">
  <title>${escapeHtml(title)}</title>
  <style>${styles}</style>
</head>
<body><main>${content}</main></body>
</html>`
}

export function androidDownloadPage(target, base, adminBaseUrl) {
  const appName = target.appName?.trim()
  const name = appName || 'Android 客户端'
  const versionPath = target.buildId ? `/${encodeURIComponent(target.buildId)}` : ''
  const version = /^\d+\.\d+\.\d+$/.test(target.version) ? `v${target.version}` : ''
  const meta = [appName && 'Android 客户端', version, 'arm64'].filter(Boolean)
  const size = packageSize(target.size)
  const repository = target.repositoryUrl
    ? `<a href="${escapeHtml(target.repositoryUrl)}" target="_blank" rel="noopener noreferrer">GitHub 仓库<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 19 19 5M6 5h13v13"/></svg></a>` : ''
  return page(`${appName ? appName + ' · ' : ''}Android 客户端下载 (Beta)`, `
    <div class="scene">${landscape}</div>
    <div class="release">
      <div class="info">
        <div class="icon">${appIcon(target.iconUrl, adminBaseUrl)}</div>
        <h1>${escapeHtml(name)} <span class="beta">Beta</span></h1>
        <p class="meta">${meta.map(item => `<span>${item}</span>`).join('')}</p>
        <a class="download" href="${base}/apk${versionPath}">
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>
          下载 APK${size ? `<span>${size}</span>` : ''}
        </a>
      </div>
      ${scanCode(base, adminBaseUrl)}
    </div>
    <footer>
      <details>
        <summary><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M9 9a3 3 0 1 1 4 2.8q-1 .4-1 2.2m0 3h.01"/></svg>安装帮助</summary>
        <p>请用 Android 手机的系统浏览器打开本页，下载后在通知栏或「下载」文件夹中打开 APK，按系统提示安装。</p>
        <p>如果在微信内无法下载，请点右上角「…」，选择「在浏览器打开」。</p>
      </details>
      <nav aria-label="开源信息"><small><a href="${base}/source${versionPath}">对应版本源码与许可</a></small>${repository}</nav>
    </footer>`)
}

export function androidSourcePage(source) {
  const { version, revision, sourceUrl, archiveUrl, licenseUrl, guideUrl, brandUrl } = source
  return page('对应版本源码与许可', `
    <article>
      <strong>Android ${escapeHtml(version)}</strong>
      <h1>对应版本源码与许可</h1>
      <code>${escapeHtml(revision)}</code>
      <ul>
        <li><a href="${escapeHtml(sourceUrl)}">在 GitHub 查看该提交的源码</a></li>
        <li><a href="${escapeHtml(archiveUrl)}">下载源码 ZIP</a></li>
        <li><a href="${escapeHtml(brandUrl)}">下载此安装包的品牌配置与图标</a></li>
        <li><a href="${escapeHtml(guideUrl)}">构建说明</a></li>
        <li><a href="${escapeHtml(licenseUrl)}">AGPL-3.0 许可证</a></li>
      </ul>
      <p>将品牌包解压后，按构建说明使用其中的配置、图标和版本号构建此版本。</p>
    </article>`)
}
