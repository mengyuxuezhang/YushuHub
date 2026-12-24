import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { isProjectId } from '../utils/slug.mjs'
import { ANDROID_APK, ANDROID_BRAND, ANDROID_SOURCE, DEFAULT_ANDROID_PUBLIC_SOURCE_REPOSITORY, MAX_ANDROID_BRAND_SIZE, androidBuildArtifacts, androidSharedSource, androidUpdateManifest, validAndroidBuildMetadata } from './android-build-artifacts.mjs'
import { artifactObjectUrl, sameBucketBuildPrefix, verifyDirectArtifact, verifyR2ReleaseObject } from './direct-build-artifacts.mjs'

async function fileSha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export function createAndroidReleaseStarter({ authorize, begin, finish, readBuild, publish, log }) {
  return async function startAndroidRelease(build, actor) {
    await authorize(build, actor)
    const files = androidBuildArtifacts(build.files)
    if (build.status !== 'succeeded' || !files.length || !(build.publicUrl || build.artifactDir)) {
      throw new Error('Android APK 和对应源码均构建完成后才可推送')
    }
    const attempt = randomUUID()
    if (!await begin(build.id, { status: 'publishing', attempt, started: Date.now() })) return readBuild(build.id)
    setImmediate(async () => {
      try {
        const current = await readBuild(build.id)
        await authorize(current, actor)
        const artifact = await publish(current, files)
        const release = { ...artifact, status: 'published', publishedAt: new Date().toISOString() }
        if (!androidUpdateManifest(release)) throw new Error('Android 发布信息无效')
        await finish(build.id, attempt, release)
        await log(build.id, '[admin] Android 正式包及源码已推送\n').catch(() => {})
      } catch (error) {
        const message = ['对应 Android 源码提交尚未在公开 GitHub 仓库提供', 'Android 版本号必须大于已发布版本'].includes(error?.message)
          ? error.message : 'Android 推送失败，请检查存储及产物后重试'
        await finish(build.id, attempt, { status: 'failed', error: message }).catch(() => {})
        await log(build.id, '[admin] Android 推送失败\n').catch(() => {})
      }
    })
    return readBuild(build.id)
  }
}

async function verifyUploadedAndroid(config, previewUrl, objectKey, file) {
  if (config.provider === 's3') return verifyDirectArtifact(artifactObjectUrl(previewUrl, file.name), file, 'r2')
  if (config.provider === 'r2') return verifyR2ReleaseObject(config, objectKey, file)
  return verifyDirectArtifact(artifactObjectUrl(previewUrl, file.name), file, 'oss')
}

export function createAndroidArtifactPublisher({ readSettings, readOssConfig, publicRoot, publicBaseUrl, temporary, copyBuildFile, uploadFile, copyObject, canAccessFile, sourceRepository = DEFAULT_ANDROID_PUBLIC_SOURCE_REPOSITORY, sourceAvailable = publicAndroidSourceAvailable, verifyUploaded = verifyUploadedAndroid, findLatestAndroidRelease = async () => null }) {
  return async function publish(build, files) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(build.id) || !isProjectId(build.projectId)) {
      throw new Error('Android 发布标识无效')
    }
    const settings = await readSettings()
    const oss = await readOssConfig(settings)
    const useOss = ['oss', 'r2', 's3'].includes(settings.artifactStorageMode)
    if (useOss && !oss.enabled) throw new Error('对象存储配置不完整')
    const relative = `android/${build.projectId}/${build.id}`
    const target = path.join(publicRoot, ...relative.split('/'))
    const directPrefix = useOss && copyObject ? sameBucketBuildPrefix(oss, build) : null
    await mkdir(temporary, { recursive: true })
    const staging = await mkdtemp(path.join(temporary, 'release-'))
    const [apk, source, metadataFile] = files
    const sharedSource = source.endsWith('-brand.zip')
    const names = [ANDROID_APK, sharedSource ? ANDROID_BRAND : ANDROID_SOURCE]
    try {
      await copyBuildFile(build, metadataFile, staging)
      const metadataPath = path.join(staging, metadataFile)
      if ((await stat(metadataPath)).size > 4096) throw new Error('Android 版本信息异常')
      const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
      if (!validAndroidBuildMetadata(metadata)) throw new Error('Android 版本信息无效')
      const previous = await findLatestAndroidRelease(build.projectId)
      if (previous && previous.buildId !== build.id && metadata.versionCode <= previous.versionCode) {
        throw new Error('Android 版本号必须大于已发布版本')
      }
      let sourceInfo
      if (sharedSource) {
        sourceInfo = { sourceRepository, sourceRevision: metadata.sourceRevision, brandSha256: metadata.brandSha256 }
        const github = androidSharedSource(sourceInfo)
        if (!github || build.target !== 'android' || metadata.sourceRevision !== build.sourceRevision
          || metadata.version !== build.version || !/^[0-9a-f]{64}$/.test(metadata.brandSha256 || '')) {
          throw new Error('Android 对应源码或品牌包校验信息无效')
        }
        if (!await sourceAvailable(github.archiveUrl)) throw new Error('对应 Android 源码提交尚未在公开 GitHub 仓库提供')
      }
      for (const [index, file] of [apk, source].entries()) {
        if (directPrefix && sharedSource && index === 0) continue
        await copyBuildFile(build, file, staging)
        const size = (await stat(path.join(staging, file))).size
        if (!size) throw new Error('Android 产物为空')
        if (sharedSource && index === 1 && (size > MAX_ANDROID_BRAND_SIZE
          || await fileSha256(path.join(staging, file)) !== sourceInfo.brandSha256)) {
          throw new Error('Android 品牌配置包校验失败')
        }
        await rename(path.join(staging, file), path.join(staging, names[index]))
      }
      const stagedApk = path.join(staging, ANDROID_APK)
      const { version, versionCode, size, sha256 } = metadata
      const sameBucket = directPrefix && sharedSource
      if (sameBucket) {
        await verifyUploaded(oss, build.publicUrl, directPrefix + '/' + apk, { name: apk, size, sha256 })
      } else if ((await stat(stagedApk)).size !== size || await fileSha256(stagedApk) !== sha256) {
        throw new Error('Android APK 校验失败')
      }
      let url
      if (useOss) {
        const prefix = [oss.prefix, 'ai', relative].filter(Boolean).join('/')
        if (sameBucket) {
          await copyObject(oss, directPrefix + '/' + apk, prefix + '/' + ANDROID_APK)
          await copyObject(oss, directPrefix + '/' + source, prefix + '/' + ANDROID_BRAND)
        } else {
          for (const name of names) await uploadFile(oss, path.join(staging, name), `${prefix}/${name}`)
        }
        url = `${oss.publicBaseUrl.replace(/\/$/, '')}/${prefix}/`
      } else {
        await mkdir(path.dirname(target), { recursive: true })
        // Each build has its own immutable directory. A retry can reuse a prior complete copy.
        if ((await Promise.all(names.map((name) => stat(path.join(target, name)).catch(() => null)))).every((item) => item?.size)) {
          if (await fileSha256(path.join(target, ANDROID_APK)) !== sha256 || (sharedSource
            && await fileSha256(path.join(target, ANDROID_BRAND)) !== sourceInfo.brandSha256)) {
            throw new Error('Android 正式包与当前构建产物不一致')
          }
        } else {
          const localStage = await mkdtemp(path.join(path.dirname(target), '.android-stage-'))
          try {
            for (const name of names) await copyFile(path.join(staging, name), path.join(localStage, name))
            await rename(localStage, target)
          } finally { await rm(localStage, { recursive: true, force: true }) }
        }
        url = `${publicBaseUrl.replace(/\/$/, '')}/${relative}/`
      }
      for (const name of names) if (!await canAccessFile({ publicUrl: url }, name)) throw new Error('Android 正式产物不可访问')
      return { url, version, versionCode, size, sha256, ...sourceInfo }
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }
}

async function publicAndroidSourceAvailable(archiveUrl) {
  try {
    const response = await fetch(archiveUrl, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(15_000) })
    return response.status === 200 && /^(?:application\/(?:zip|octet-stream))(?:;|$)/i.test(response.headers.get('content-type') || '')
  } catch {
    return false
  }
}
