#!/usr/bin/env node
/**
 * CI 专用：在已启动的 PostgreSQL 容器内验证 OPDS 只读 feed 的 ETag / 条件请求。
 *
 * 由 workflow 通过 docker exec 在 smanga-pg-ci 容器内执行：
 *   - 创建临时 admin / 无媒体权限 viewer 用户以及一个媒体库/漫画/章节夹具；
 *   - 校验各 OPDS feed 返回强 ETag、Vary: Authorization、Cache-Control: no-cache；
 *   - 校验同一请求 ETag 稳定、If-None-Match 命中返回 304 且无 body；
 *   - 校验不同用户/可见集 ETag 不同，跨用户 If-None-Match 不误返回 304；
 *   - 校验数据内容变化后旧 ETag 返回 200 与新内容，最后清理夹具。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'

const BASE_URL = (process.env.SMANGA_CI_BASE_URL || 'http://127.0.0.1:9797').replace(/\/+$/, '')
const envFile = process.env.SMANGA_CI_ENV_FILE || '/app/adonis/.env'

function readDatabaseUrl() {
  if (process.env.SMANGA_CI_DB_URL) return process.env.SMANGA_CI_DB_URL
  const env = fs.readFileSync(envFile, 'utf8')
  const line = env.split(/\r?\n/).find((item) => item.startsWith('DB_URL_POSTGRESQL='))
  assert.ok(line, `DB_URL_POSTGRESQL not found in ${envFile}`)
  return line.slice('DB_URL_POSTGRESQL='.length).trim()
}

const dbUrl = readDatabaseUrl()
const { PrismaClient } = await import('@prisma/client')
const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } })

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const password = 'ci-etag-pass'
const passwordMd5 = crypto.createHash('md5').update(password).digest('hex')
const adminName = `ci_etag_admin_${suffix}`
const viewerName = `ci_etag_viewer_${suffix}`
const mediaName = `CI ETag Library ${suffix}`

function basicHeader(userName) {
  return 'Basic ' + Buffer.from(`${userName}:${password}`).toString('base64')
}

async function request(path, { auth, headers } = {}) {
  const requestHeaders = { ...(headers || {}) }
  if (auth) requestHeaders.Authorization = basicHeader(auth)
  const response = await fetch(BASE_URL + path, { headers: requestHeaders })
  const body = await response.text()
  return { status: response.status, headers: response.headers, body }
}

async function expectConditionalFeed(path, auth, expectedCacheControl = 'no-cache') {
  const first = await request(path, { auth })
  assert.equal(
    first.status,
    200,
    `${path} expected 200, got ${first.status}; body=${first.body.slice(0, 500)}`
  )
  const etag = first.headers.get('etag') || ''
  assert.match(etag, /^"[^"\s]+"$/, `${path} expected strong ETag, got ${JSON.stringify(etag)}`)
  assert.equal(first.headers.get('cache-control'), expectedCacheControl, `${path} cache-control`)
  assert.match(first.headers.get('vary') || '', /authorization/i, `${path} Vary: Authorization`)
  assert.ok(first.body.length > 0, `${path} expected non-empty feed`)

  const second = await request(path, { auth })
  assert.equal(second.status, 200, `${path} second request expected 200`)
  assert.equal(second.headers.get('etag'), etag, `${path} ETag must be stable across requests`)
  assert.equal(second.body, first.body, `${path} feed body must be byte-stable across requests`)

  const cached = await request(path, { auth, headers: { 'If-None-Match': etag } })
  assert.equal(cached.status, 304, `${path} If-None-Match expected 304, got ${cached.status}`)
  assert.equal(cached.body, '', `${path} 304 must not include a body`)
  assert.equal(cached.headers.get('etag'), etag, `${path} 304 must keep ETag`)
  assert.equal(
    cached.headers.get('cache-control'),
    expectedCacheControl,
    `${path} 304 must keep Cache-Control`
  )
  assert.match(cached.headers.get('vary') || '', /authorization/i, `${path} 304 must keep Vary`)

  const stale = await request(path, { auth, headers: { 'If-None-Match': '"ci-stale-etag"' } })
  assert.equal(stale.status, 200, `${path} stale If-None-Match expected 200`)
  assert.equal(stale.body, first.body, `${path} stale ETag must return same feed body`)
  return etag
}

let admin
let viewer
let media
let pathRow
let manga
let chapter
let tag
let mangaTag

try {
  admin = await prisma.user.create({
    data: { userName: adminName, passWord: passwordMd5, role: 'admin', mediaPermit: 'all' },
  })
  viewer = await prisma.user.create({
    data: { userName: viewerName, passWord: passwordMd5, role: 'user', mediaPermit: 'limit' },
  })
  media = await prisma.media.create({ data: { mediaName, mediaType: 0 } })
  pathRow = await prisma.path.create({
    data: { mediaId: media.mediaId, pathContent: `/tmp/${mediaName}` },
  })
  manga = await prisma.manga.create({
    data: {
      mediaId: media.mediaId,
      pathId: pathRow.pathId,
      mangaName: 'CI ETag Manga',
      mangaPath: `/tmp/${mediaName}/manga`,
      title: 'CI ETag Manga',
      chapterCount: 1,
    },
  })
  chapter = await prisma.chapter.create({
    data: {
      mangaId: manga.mangaId,
      mediaId: media.mediaId,
      pathId: pathRow.pathId,
      chapterName: 'CI ETag Chapter',
      chapterPath: `/tmp/${mediaName}/chapter`,
      chapterType: 'img',
      chapterNumber: '00001',
      picNum: 1,
    },
  })
  const tagName = `CI-ETag-Tag-${suffix}`
  tag = await prisma.tag.create({ data: { tagName } })
  mangaTag = await prisma.mangaTag.create({
    data: { mangaId: manga.mangaId, tagId: tag.tagId },
  })

  const adminLatest = await expectConditionalFeed('/api/opds/latest', adminName)
  await expectConditionalFeed('/api/opds', adminName)
  await expectConditionalFeed('/api/opds/collects', adminName)
  await expectConditionalFeed('/api/opds/libraries', adminName)
  await expectConditionalFeed(`/api/opds/libraries/${media.mediaId}`, adminName)
  await expectConditionalFeed(`/api/opds/manga/${manga.mangaId}`, adminName)
  await expectConditionalFeed(`/api/opds/chapter/${chapter.chapterId}`, adminName)
  await expectConditionalFeed('/api/opds/search?q=ETag', adminName)
  await expectConditionalFeed('/api/opds/opensearch.xml', adminName, 'public, max-age=3600')

  // Issue #19: search by tag name; totalResults must reflect the filtered count.
  const tagPath = `/api/opds/search?q=${encodeURIComponent(tagName)}`
  await expectConditionalFeed(tagPath, adminName)
  const tagSearch = await request(tagPath, { auth: adminName })
  assert.match(tagSearch.body, /<opensearch:totalResults>1<\/opensearch:totalResults>/)
  assert.match(tagSearch.body, /CI ETag Manga/)

  // viewer 无任何媒体权限：可见集与 admin 不同，ETag 必须不同且不能共享 304。
  const viewerLatest = await expectConditionalFeed('/api/opds/latest', viewerName)
  assert.notEqual(viewerLatest, adminLatest, 'different visibility must not share ETag')
  const cross = await request('/api/opds/latest', {
    auth: adminName,
    headers: { 'If-None-Match': viewerLatest },
  })
  assert.equal(cross.status, 200, 'admin using viewer ETag must get 200, not 304')
  assert.equal(cross.headers.get('etag'), adminLatest)

  const viewerLibs = await expectConditionalFeed('/api/opds/libraries', viewerName)
  const adminLibs = await expectConditionalFeed('/api/opds/libraries', adminName)
  assert.notEqual(viewerLibs, adminLibs, 'libraries ETag must reflect permitted media set')

  const forbidden = await request(`/api/opds/manga/${manga.mangaId}`, {
    auth: viewerName,
    headers: { 'If-None-Match': `"ci-forbidden"` },
  })
  assert.equal(forbidden.status, 403, 'forbidden user must get 403 before conditional handling')

  const unauthenticated = await request('/api/opds/latest', {
    headers: { 'If-None-Match': adminLatest },
  })
  assert.equal(unauthenticated.status, 401, 'unauthenticated conditional request must get 401')

  // 数据内容变化后必须返回 200 + 新 ETag；新 ETag 可继续 304。
  await prisma.manga.update({
    where: { mangaId: manga.mangaId },
    data: { title: 'CI ETag Manga Updated' },
  })
  const changed = await request('/api/opds/latest', {
    auth: adminName,
    headers: { 'If-None-Match': adminLatest },
  })
  assert.equal(changed.status, 200, 'changed content with old ETag must return 200')
  const changedEtag = changed.headers.get('etag') || ''
  assert.notEqual(changedEtag, adminLatest, 'changed content must produce a new ETag')
  assert.match(changed.body, /CI ETag Manga Updated/)
  const changedCached = await request('/api/opds/latest', {
    auth: adminName,
    headers: { 'If-None-Match': changedEtag },
  })
  assert.equal(changedCached.status, 304, 'new ETag must revalidate with 304')

  console.log(
    `[opds-etag-ci] ETag/304 + per-user isolation + invalidation OK (admin=${adminLatest}, viewer=${viewerLatest})`
  )
} finally {
  if (mangaTag) await prisma.mangaTag.deleteMany({ where: { mangaTagId: mangaTag.mangaTagId } }).catch(() => {})
  if (tag) await prisma.tag.deleteMany({ where: { tagId: tag.tagId } }).catch(() => {})
  if (chapter) await prisma.chapter.deleteMany({ where: { chapterId: chapter.chapterId } }).catch(() => {})
  if (manga) await prisma.manga.deleteMany({ where: { mangaId: manga.mangaId } }).catch(() => {})
  if (pathRow) await prisma.path.deleteMany({ where: { pathId: pathRow.pathId } }).catch(() => {})
  if (media) await prisma.media.deleteMany({ where: { mediaId: media.mediaId } }).catch(() => {})
  if (admin) await prisma.user.deleteMany({ where: { userId: admin.userId } }).catch(() => {})
  if (viewer) await prisma.user.deleteMany({ where: { userId: viewer.userId } }).catch(() => {})
  await prisma.$disconnect().catch(() => {})
}
