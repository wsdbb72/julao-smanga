#!/usr/bin/env node
/**
 * CI 专用（Issue #27）：在运行中的 PostgreSQL 容器内验证 OPDS / OPDS-PSE 兼容性。
 *
 * 通过真实 HTTP + 数据库夹具验证：
 * - PSE 页码 0..N-1：page/0 返回第 1 张、page/N-1 返回最后一张、page/N → 404、
 *   page/-1 → 400；PDF page/0 返回 application/pdf；width 占位符/空/非数字不报错；
 * - 进度双向同步：page 0 → latest.page=1 且 finish=0，page N-1 → finish=1；
 *   连发合并去抖，历史只补一次；manga/chapter feed 输出 pse:lastRead/lastReadDate；
 * - HTTP Range：实文件与目录 CBZ 的 200/206/416/HEAD/Accept-Ranges/Content-Range/
 *   Content-Length/If-Range/多段忽略；图片响应 Content-Length 与 Range；
 * - libraries/:mediaId：标量 pathId 过滤（排除已删 path）、按 mangaName 排序分页；
 * - Web /api/image 仍保持 1-based，不受 OPDS 0-based 改动影响。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'

const BASE_URL = (process.env.SMANGA_CI_BASE_URL || 'http://127.0.0.1:9797').replace(/\/+$/, '')
const envFile = process.env.SMANGA_CI_ENV_FILE || '/app/adonis/.env'

async function readDatabaseUrl() {
  if (process.env.SMANGA_CI_DB_URL) return process.env.SMANGA_CI_DB_URL
  const env = await fs.readFile(envFile, 'utf8')
  const line = env.split(/\r?\n/).find((item) => item.startsWith('DB_URL_POSTGRESQL='))
  assert.ok(line, `DB_URL_POSTGRESQL not found in ${envFile}`)
  return line.slice('DB_URL_POSTGRESQL='.length).trim()
}

const dbUrl = await readDatabaseUrl()
const { PrismaClient } = await import('@prisma/client')
const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } })

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
const password = 'ci-issue27-pass'
const passwordMd5 = crypto.createHash('md5').update(password).digest('hex')
const adminName = `ci_issue27_admin_${suffix}`
const tokenValue = `ci27_token_${suffix}`

const mediaIds = []
const pathIds = []
const chapterIds = []
let admin = null
let tokenRow = null
let tempDir = null
let progressRequests = 0

function basicHeader(userName) {
  return 'Basic ' + Buffer.from(`${userName}:${password}`).toString('base64')
}

async function requestBuffer(pathname, { auth, token, headers = {}, method = 'GET' } = {}) {
  const requestHeaders = { ...headers }
  if (auth) requestHeaders.Authorization = basicHeader(auth)
  if (token) requestHeaders.token = token
  const response = await fetch(BASE_URL + pathname, { method, headers: requestHeaders })
  const body = await response.arrayBuffer()
  return { status: response.status, headers: response.headers, buffer: Buffer.from(body) }
}

async function requestText(pathname, options = {}) {
  const result = await requestBuffer(pathname, options)
  return { ...result, text: result.buffer.toString('utf8') }
}

function expectStatus(result, expected, label) {
  assert.equal(
    result.status,
    expected,
    `${label}: expected ${expected}, got ${result.status}; body=${result.buffer
      .toString('utf8')
      .slice(0, 300)}`
  )
}

async function writeFixtureFile(filePath, data) {
  await fs.writeFile(filePath, data, { mode: 0o644 })
  await fs.chmod(filePath, 0o644)
}

async function mkdirFixture(dirPath) {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o755 })
  await fs.chmod(dirPath, 0o755)
}

async function makePng(color, width = 64, height = 80) {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer()
}

async function waitFor(check, { timeoutMs = 7000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastValue
  while (Date.now() < deadline) {
    lastValue = await check()
    if (lastValue) return lastValue
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`timeout waiting for ${label} (last=${JSON.stringify(lastValue)})`)
}

async function latestFor(chapterId) {
  return prisma.latest.findUnique({
    where: { chapterId_userId: { chapterId, userId: admin.userId } },
  })
}

async function waitLatest(chapterId, expected, label) {
  return waitFor(
    async () => {
      const row = await latestFor(chapterId)
      if (!row) return null
      if (
        Number(row.page) === expected.page &&
        Number(row.count) === expected.count &&
        Number(row.finish) === expected.finish
      ) {
        return row
      }
      return null
    },
    { label }
  )
}

function entryBlocks(xml) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((match) => match[1])
}

function entryTitles(xml) {
  return entryBlocks(xml).map((block) => /<title>([\s\S]*?)<\/title>/.exec(block)?.[1] || '')
}

try {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'smanga-issue27-'))
  await fs.chmod(tempDir, 0o755)

  // ---- 磁盘夹具：目录章节图片、真实 CBZ、PDF、封面 ----
  const dirA = path.join(tempDir, 'chapter-a')
  const dirB = path.join(tempDir, 'chapter-b')
  await mkdirFixture(dirA)
  await mkdirFixture(dirB)

  const imgA = [
    await makePng('#cc3344'),
    await makePng('#33aa55'),
    await makePng('#3355cc'),
  ]
  const imgB = [await makePng('#dd9922'), await makePng('#7722cc')]
  for (let i = 0; i < imgA.length; i++) {
    await writeFixtureFile(path.join(dirA, `00${i + 1}.png`), imgA[i])
  }
  for (let i = 0; i < imgB.length; i++) {
    await writeFixtureFile(path.join(dirB, `00${i + 1}.png`), imgB[i])
  }

  const coverBuffer = await makePng('#224488', 16, 16)
  const coverPath = path.join(tempDir, 'cover.png')
  await writeFixtureFile(coverPath, coverBuffer)

  const realCbzBytes = Buffer.alloc(2048)
  realCbzBytes.write('PK\x03\x04', 0, 'binary')
  for (let i = 4; i < realCbzBytes.length; i++) realCbzBytes[i] = (i * 31 + 7) % 251
  const realCbzPath = path.join(tempDir, 'real-chapter.cbz')
  await writeFixtureFile(realCbzPath, realCbzBytes)

  const pdfBytes = Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
    'utf8'
  )
  const pdfPath = path.join(tempDir, 'chapter.pdf')
  await writeFixtureFile(pdfPath, pdfBytes)

  // ---- 数据库夹具：用户、读写进度用漫画/章节 ----
  admin = await prisma.user.create({
    data: { userName: adminName, passWord: passwordMd5, role: 'admin', mediaPermit: 'all' },
  })
  tokenRow = await prisma.token.create({
    data: { userId: admin.userId, token: tokenValue },
  })

  const media = await prisma.media.create({
    data: { mediaName: `CI Issue27 Library ${suffix}`, mediaType: 0 },
  })
  mediaIds.push(media.mediaId)

  const activePath = await prisma.path.create({
    data: { mediaId: media.mediaId, pathContent: tempDir },
  })
  pathIds.push(activePath.pathId)

  const readingManga = await prisma.manga.create({
    data: {
      mediaId: media.mediaId,
      pathId: activePath.pathId,
      mangaName: `CI-27 Reading Manga ${suffix}`,
      mangaPath: path.join(tempDir, 'reading-manga'),
      title: `CI-27 Reading Manga ${suffix}`,
      mangaCover: coverPath,
      chapterCount: 4,
    },
  })

  const chapterA = await prisma.chapter.create({
    data: {
      mangaId: readingManga.mangaId,
      mediaId: media.mediaId,
      pathId: activePath.pathId,
      chapterName: 'Chapter A (dir 3 pages)',
      chapterPath: dirA,
      chapterType: 'img',
      chapterNumber: '00001',
      picNum: 3,
    },
  })
  const chapterB = await prisma.chapter.create({
    data: {
      mangaId: readingManga.mangaId,
      mediaId: media.mediaId,
      pathId: activePath.pathId,
      chapterName: 'Chapter B (dir 2 pages)',
      chapterPath: dirB,
      chapterType: 'img',
      chapterNumber: '00002',
      picNum: 2,
      chapterCover: coverPath,
    },
  })
  const chapterZip = await prisma.chapter.create({
    data: {
      mangaId: readingManga.mangaId,
      mediaId: media.mediaId,
      pathId: activePath.pathId,
      chapterName: 'Chapter Zip (real file)',
      chapterPath: realCbzPath,
      chapterType: 'zip',
      chapterNumber: '00003',
      picNum: 1,
    },
  })
  const chapterPdf = await prisma.chapter.create({
    data: {
      mangaId: readingManga.mangaId,
      mediaId: media.mediaId,
      pathId: activePath.pathId,
      chapterName: 'Chapter PDF',
      chapterPath: pdfPath,
      chapterType: 'pdf',
      chapterNumber: '00004',
      picNum: 2,
    },
  })
  chapterIds.push(chapterA.chapterId, chapterB.chapterId, chapterZip.chapterId, chapterPdf.chapterId)

  const auth = adminName

  // ---- A. PSE 0-based 页码映射 ----
  const page0 = await requestBuffer(
    `/api/opds/chapter/${chapterA.chapterId}/page/0?width=%7BmaxWidth%7D`,
    { auth }
  )
  expectStatus(page0, 200, 'PSE page/0')
  assert.equal(page0.headers.get('content-type'), 'image/png', 'PSE page/0 MIME')
  assert.equal(page0.headers.get('content-length'), String(imgA[0].length), 'PSE page/0 length')
  assert.equal(page0.headers.get('accept-ranges'), 'bytes', 'PSE page/0 Accept-Ranges')
  assert.ok(page0.buffer.equals(imgA[0]), 'PSE page/0 must map to 1-based page 1')
  progressRequests++

  await waitLatest(
    chapterA.chapterId,
    { page: 1, count: 3, finish: 0 },
    'PSE page/0 progress (1-based page 1)'
  )
  assert.equal(
    await prisma.history.count({ where: { userId: admin.userId, chapterId: chapterA.chapterId } }),
    1,
    'first PSE page must create exactly one history row'
  )

  const page1 = await requestBuffer(
    `/api/opds/chapter/${chapterA.chapterId}/page/1?width=abc`,
    { auth }
  )
  expectStatus(page1, 200, 'PSE page/1 width=abc')
  assert.ok(page1.buffer.equals(imgA[1]), 'PSE page/1 must map to 2nd image; width=abc ignored')
  progressRequests++

  const page2 = await requestBuffer(`/api/opds/chapter/${chapterA.chapterId}/page/2?width=`, {
    auth,
  })
  expectStatus(page2, 200, 'PSE page/2 width=')
  assert.ok(page2.buffer.equals(imgA[2]), 'PSE page/2 must map to last image; empty width ignored')
  progressRequests++

  await waitLatest(
    chapterA.chapterId,
    { page: 3, count: 3, finish: 1 },
    'PSE last page progress (finish=1)'
  )
  assert.equal(
    await prisma.history.count({ where: { userId: admin.userId, chapterId: chapterA.chapterId } }),
    1,
    'debounced progress must not duplicate history rows'
  )

  // ---- B. lastRead 在 manga feed / chapter entry 渲染 ----
  const mangaFeed = await requestText(`/api/opds/manga/${readingManga.mangaId}`, { auth })
  expectStatus(mangaFeed, 200, 'manga feed')
  assert.ok(mangaFeed.text.includes('pse:count="3"'))
  assert.ok(mangaFeed.text.includes('pse:count="2"'))
  assert.equal(
    (mangaFeed.text.match(/pse:lastRead="3"/g) || []).length,
    1,
    'manga feed must render lastRead once for the chapter with progress'
  )
  assert.equal(
    (mangaFeed.text.match(/pse:lastReadDate="/g) || []).length,
    1,
    'manga feed must render lastReadDate once'
  )
  assert.match(mangaFeed.text, /pse:lastReadDate="20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/)

  // Issue #32: 章节 feed 的 acquisition MIME 必须按真实章节类型/路径给出，不能退化为 octet-stream
  // （控制层 select 缺少 chapterPath 时 zip/pdf 章节会让可达漫画等客户端判定章节不可读而显示为空）。
  const entryFor = (chapterId) => {
    const match = mangaFeed.text.match(
      new RegExp(`<entry>[\\s\\S]*?/opds/chapter/${chapterId}</id>[\\s\\S]*?</entry>`)
    )
    assert.ok(match, `manga feed entry for chapter ${chapterId}`)
    return match[0]
  }
  const zipFeedEntry = entryFor(chapterZip.chapterId)
  assert.ok(
    zipFeedEntry.includes(
      `/opds/chapter/${chapterZip.chapterId}/download" type="application/vnd.comicbook+zip"`
    ),
    'zip chapter download link must be application/vnd.comicbook+zip'
  )
  assert.ok(zipFeedEntry.includes('http://vaemendis.net/opds-pse/stream'))
  assert.ok(
    !mangaFeed.text.includes('type="application/octet-stream"'),
    'manga feed must not downgrade readable chapters to application/octet-stream'
  )
  const pdfFeedEntry = entryFor(chapterPdf.chapterId)
  assert.ok(
    pdfFeedEntry.includes(
      `/opds/chapter/${chapterPdf.chapterId}/download" type="application/pdf"`
    ),
    'pdf chapter download link must be application/pdf'
  )
  assert.ok(entryFor(chapterA.chapterId).includes('type="application/vnd.comicbook+zip"'))

  const entryA = await requestText(`/api/opds/chapter/${chapterA.chapterId}`, { auth })
  expectStatus(entryA, 200, 'chapter A entry')
  assert.ok(entryA.text.includes('pse:lastRead="3"'))
  assert.ok(entryA.text.includes(`/opds/manga/${readingManga.mangaId}/cover`))

  const entryB = await requestText(`/api/opds/chapter/${chapterB.chapterId}`, { auth })
  expectStatus(entryB, 200, 'chapter B entry')
  assert.ok(!entryB.text.includes('pse:lastRead='), 'chapter without progress must not carry lastRead')
  assert.ok(entryB.text.includes(`/opds/chapter/${chapterB.chapterId}/cover`))

  // ---- A 边界：page >= N → 404；负数/小数/非数字 → 400；HEAD 不写进度 ----
  expectStatus(
    await requestBuffer(`/api/opds/chapter/${chapterA.chapterId}/page/3`, { auth }),
    404,
    'PSE page/N'
  )
  expectStatus(
    await requestBuffer(`/api/opds/chapter/${chapterA.chapterId}/page/-1`, { auth }),
    400,
    'PSE page/-1'
  )
  expectStatus(
    await requestBuffer(`/api/opds/chapter/${chapterA.chapterId}/page/abc`, { auth }),
    400,
    'PSE page/abc'
  )
  expectStatus(
    await requestBuffer(`/api/opds/chapter/${chapterA.chapterId}/page/1.5`, { auth }),
    400,
    'PSE page/1.5'
  )

  const headPage = await requestBuffer(`/api/opds/chapter/${chapterA.chapterId}/page/0`, {
    auth,
    method: 'HEAD',
  })
  expectStatus(headPage, 200, 'HEAD PSE page/0')
  assert.equal(headPage.buffer.length, 0, 'HEAD must not return a body')
  assert.equal(
    headPage.headers.get('content-length'),
    String(imgA[0].length),
    'HEAD must preserve Content-Length'
  )
  await new Promise((resolve) => setTimeout(resolve, 2000))
  const afterHeadLatest = await latestFor(chapterA.chapterId)
  assert.equal(Number(afterHeadLatest?.page), 3, 'HEAD probe must not rewrite reading progress')

  // ---- width 缩图容错 & B 章节进度映射 ----
  const thumbB = await requestBuffer(
    `/api/opds/chapter/${chapterB.chapterId}/page/0?width=32`,
    { auth }
  )
  expectStatus(thumbB, 200, 'PSE thumbnail width=32')
  assert.equal(thumbB.headers.get('content-type'), 'image/jpeg')
  assert.ok(thumbB.buffer.length > 0 && thumbB.buffer[0] === 0xff && thumbB.buffer[1] === 0xd8)
  progressRequests++

  const placeholderB = await requestBuffer(
    `/api/opds/chapter/${chapterB.chapterId}/page/0?width=%7BmaxWidth%7D`,
    { auth }
  )
  expectStatus(placeholderB, 200, 'PSE width={maxWidth}')
  assert.ok(placeholderB.buffer.equals(imgB[0]), 'non-numeric width must fall back to original')

  const emptyWidthB = await requestBuffer(
    `/api/opds/chapter/${chapterB.chapterId}/page/0?width=`,
    { auth }
  )
  expectStatus(emptyWidthB, 200, 'PSE width=')
  assert.ok(emptyWidthB.buffer.equals(imgB[0]))

  const alphaWidthB = await requestBuffer(
    `/api/opds/chapter/${chapterB.chapterId}/page/0?width=abc`,
    { auth }
  )
  expectStatus(alphaWidthB, 200, 'PSE width=abc')
  assert.ok(alphaWidthB.buffer.equals(imgB[0]))

  await waitLatest(
    chapterB.chapterId,
    { page: 1, count: 2, finish: 0 },
    'chapter B progress page 1'
  )

  // ---- PDF page=0 返回原 PDF，不当作图片缩图 ----
  const pdfPage0 = await requestBuffer(
    `/api/opds/chapter/${chapterPdf.chapterId}/page/0`,
    { auth }
  )
  expectStatus(pdfPage0, 200, 'PDF page/0')
  assert.equal(pdfPage0.headers.get('content-type'), 'application/pdf')
  assert.equal(pdfPage0.headers.get('content-length'), String(pdfBytes.length))
  assert.ok(pdfPage0.buffer.equals(pdfBytes), 'PDF page/0 must return original PDF bytes')
  progressRequests++

  const pdfRange = await requestBuffer(
    `/api/opds/chapter/${chapterPdf.chapterId}/page/0`,
    { auth, headers: { Range: 'bytes=0-3' } }
  )
  expectStatus(pdfRange, 206, 'PDF page/0 Range')
  assert.equal(pdfRange.headers.get('content-range'), `bytes 0-3/${pdfBytes.length}`)
  assert.equal(pdfRange.headers.get('content-length'), '4')
  assert.equal(pdfRange.buffer.toString('utf8'), '%PDF')
  progressRequests++

  expectStatus(
    await requestBuffer(`/api/opds/chapter/${chapterPdf.chapterId}/page/1`, { auth }),
    404,
    'PDF page/1'
  )

  // ---- C. HTTP Range：真实文件下载（CBZ 文件） ----
  const downloadPath = `/api/opds/chapter/${chapterZip.chapterId}/download`
  const fullFile = await requestBuffer(downloadPath, { auth })
  expectStatus(fullFile, 200, 'real file download')
  assert.equal(fullFile.headers.get('content-type'), 'application/vnd.comicbook+zip')
  assert.equal(fullFile.headers.get('content-length'), String(realCbzBytes.length))
  assert.equal(fullFile.headers.get('accept-ranges'), 'bytes')
  assert.ok(fullFile.buffer.equals(realCbzBytes))
  const fileEtag = fullFile.headers.get('etag') || ''
  assert.match(fileEtag, /^"smanga-chapter-/)
  assert.ok(fullFile.headers.get('last-modified'))

  const headFile = await requestBuffer(downloadPath, { auth, method: 'HEAD' })
  expectStatus(headFile, 200, 'HEAD real file')
  assert.equal(headFile.buffer.length, 0)
  assert.equal(headFile.headers.get('content-length'), String(realCbzBytes.length))

  const range1019 = await requestBuffer(downloadPath, {
    auth,
    headers: { Range: 'bytes=10-19' },
  })
  expectStatus(range1019, 206, 'Range bytes=10-19')
  assert.equal(range1019.headers.get('content-range'), `bytes 10-19/${realCbzBytes.length}`)
  assert.equal(range1019.headers.get('content-length'), '10')
  assert.ok(range1019.buffer.equals(realCbzBytes.subarray(10, 20)))

  const suffixRange = await requestBuffer(downloadPath, {
    auth,
    headers: { Range: 'bytes=-16' },
  })
  expectStatus(suffixRange, 206, 'Range bytes=-16')
  assert.equal(
    suffixRange.headers.get('content-range'),
    `bytes ${realCbzBytes.length - 16}-${realCbzBytes.length - 1}/${realCbzBytes.length}`
  )
  assert.ok(suffixRange.buffer.equals(realCbzBytes.subarray(-16)))

  const openEndedRange = await requestBuffer(downloadPath, {
    auth,
    headers: { Range: 'bytes=0-' },
  })
  expectStatus(openEndedRange, 206, 'Range bytes=0-')
  assert.equal(
    openEndedRange.headers.get('content-range'),
    `bytes 0-${realCbzBytes.length - 1}/${realCbzBytes.length}`
  )
  assert.ok(openEndedRange.buffer.equals(realCbzBytes))

  const unsatisfiable = await requestBuffer(downloadPath, {
    auth,
    headers: { Range: `bytes=${realCbzBytes.length}-` },
  })
  expectStatus(unsatisfiable, 416, 'Range unsatisfiable')
  assert.equal(
    unsatisfiable.headers.get('content-range'),
    `bytes */${realCbzBytes.length}`
  )
  assert.equal(unsatisfiable.headers.get('content-length'), '0')
  assert.equal(unsatisfiable.buffer.length, 0)

  const multiRange = await requestBuffer(downloadPath, {
    auth,
    headers: { Range: 'bytes=0-1,4-5' },
  })
  expectStatus(multiRange, 200, 'multipart Range ignored')
  assert.ok(multiRange.buffer.equals(realCbzBytes))

  const malformedRange = await requestBuffer(downloadPath, {
    auth,
    headers: { Range: 'bytes=abc' },
  })
  expectStatus(malformedRange, 200, 'malformed Range ignored')
  assert.ok(malformedRange.buffer.equals(realCbzBytes))

  const ifRangeMatch = await requestBuffer(downloadPath, {
    auth,
    headers: { Range: 'bytes=0-3', 'If-Range': fileEtag },
  })
  expectStatus(ifRangeMatch, 206, 'If-Range matching ETag')
  assert.ok(ifRangeMatch.buffer.equals(realCbzBytes.subarray(0, 4)))

  const ifRangeStale = await requestBuffer(downloadPath, {
    auth,
    headers: { Range: 'bytes=4-7', 'If-Range': '"stale-etag"' },
  })
  expectStatus(ifRangeStale, 200, 'If-Range stale ETag')
  assert.ok(ifRangeStale.buffer.equals(realCbzBytes))

  // ---- C. HTTP Range：目录章节流式 CBZ ----
  const dirDownloadPath = `/api/opds/chapter/${chapterA.chapterId}/download`
  const headCbz = await requestBuffer(dirDownloadPath, { auth, method: 'HEAD' })
  expectStatus(headCbz, 200, 'HEAD directory CBZ')
  assert.equal(headCbz.headers.get('content-type'), 'application/vnd.comicbook+zip')
  assert.equal(headCbz.headers.get('accept-ranges'), 'bytes')
  assert.equal(headCbz.buffer.length, 0, 'HEAD CBZ must not return a body')
  const cbzLength = Number(headCbz.headers.get('content-length') || 0)
  assert.ok(cbzLength > 0, 'HEAD directory CBZ must expose Content-Length')

  const fullCbz = await requestBuffer(dirDownloadPath, { auth })
  expectStatus(fullCbz, 200, 'GET directory CBZ')
  assert.equal(Number(fullCbz.headers.get('content-length')), cbzLength)
  assert.equal(fullCbz.buffer.length, cbzLength)
  assert.equal(fullCbz.buffer.subarray(0, 4).toString('hex'), '504b0304')

  const cbzRange = await requestBuffer(dirDownloadPath, {
    auth,
    headers: { Range: 'bytes=0-3' },
  })
  expectStatus(cbzRange, 206, 'directory CBZ Range 0-3')
  assert.equal(cbzRange.headers.get('content-range'), `bytes 0-3/${cbzLength}`)
  assert.equal(cbzRange.headers.get('content-length'), '4')
  assert.ok(cbzRange.buffer.equals(fullCbz.buffer.subarray(0, 4)))

  const cbzMidRange = await requestBuffer(dirDownloadPath, {
    auth,
    headers: { Range: 'bytes=40-79' },
  })
  expectStatus(cbzMidRange, 206, 'directory CBZ Range 40-79')
  assert.ok(cbzMidRange.buffer.equals(fullCbz.buffer.subarray(40, 80)))

  const cbzSuffix = await requestBuffer(dirDownloadPath, {
    auth,
    headers: { Range: 'bytes=-32' },
  })
  expectStatus(cbzSuffix, 206, 'directory CBZ suffix Range')
  assert.ok(cbzSuffix.buffer.equals(fullCbz.buffer.subarray(-32)))

  const cbz416 = await requestBuffer(dirDownloadPath, {
    auth,
    headers: { Range: `bytes=${cbzLength}-` },
  })
  expectStatus(cbz416, 416, 'directory CBZ unsatisfiable Range')
  assert.equal(cbz416.headers.get('content-range'), `bytes */${cbzLength}`)
  assert.equal(cbz416.headers.get('content-length'), '0')
  assert.equal(cbz416.buffer.length, 0)

  const cbzMulti = await requestBuffer(dirDownloadPath, {
    auth,
    headers: { Range: 'bytes=0-1,4-5' },
  })
  expectStatus(cbzMulti, 200, 'directory CBZ multipart ignored')
  assert.equal(cbzMulti.buffer.length, cbzLength)

  // ---- C. 图片响应 Content-Length / Range（send_image + chapter_page 原图分支） ----
  const coverFull = await requestBuffer(`/api/opds/chapter/${chapterB.chapterId}/cover`, { auth })
  expectStatus(coverFull, 200, 'chapter cover')
  assert.equal(coverFull.headers.get('content-type'), 'image/png')
  assert.equal(coverFull.headers.get('content-length'), String(coverBuffer.length))
  assert.ok(coverFull.buffer.equals(coverBuffer))

  const coverRange = await requestBuffer(`/api/opds/chapter/${chapterB.chapterId}/cover`, {
    auth,
    headers: { Range: 'bytes=0-7' },
  })
  expectStatus(coverRange, 206, 'chapter cover Range')
  assert.equal(coverRange.headers.get('content-range'), `bytes 0-7/${coverBuffer.length}`)
  assert.equal(coverRange.headers.get('content-length'), '8')
  assert.ok(coverRange.buffer.equals(coverBuffer.subarray(0, 8)))

  const pageRange = await requestBuffer(`/api/opds/chapter/${chapterA.chapterId}/page/2`, {
    auth,
    headers: { Range: 'bytes=0-3' },
  })
  expectStatus(pageRange, 206, 'PSE original image Range')
  assert.equal(pageRange.headers.get('content-range'), `bytes 0-3/${imgA[2].length}`)
  assert.ok(pageRange.buffer.equals(imgA[2].subarray(0, 4)))
  progressRequests++

  // ---- Web /image 仍为 1-based ----
  const webPage1 = await requestBuffer(
    `/api/image?chapterId=${chapterA.chapterId}&page=1`,
    { token: tokenValue }
  )
  expectStatus(webPage1, 200, 'Web /api/image page=1')
  assert.ok(webPage1.buffer.equals(imgA[0]), 'Web /image page=1 must still return first image')
  const webPage0 = await requestBuffer(
    `/api/image?chapterId=${chapterA.chapterId}&page=0`,
    { token: tokenValue }
  )
  assert.ok(webPage0.status >= 400 && webPage0.status < 500, 'Web /image page=0 must be rejected')

  // ---- D. libraries/:mediaId：标量 pathId 过滤 + 排序分页 ----
  const libMedia = await prisma.media.create({
    data: { mediaName: `CI Issue27 Perf Library ${suffix}`, mediaType: 0 },
  })
  mediaIds.push(libMedia.mediaId)
  const libPathActive = await prisma.path.create({
    data: { mediaId: libMedia.mediaId, pathContent: tempDir },
  })
  const libPathDeleted = await prisma.path.create({
    data: { mediaId: libMedia.mediaId, pathContent: tempDir, deleteFlag: 1 },
  })
  pathIds.push(libPathActive.pathId, libPathDeleted.pathId)

  const libMangas = Array.from({ length: 35 }, (_, index) => {
    const name = `ci27lib${String(index + 1).padStart(3, '0')}`
    return {
      mediaId: libMedia.mediaId,
      pathId: libPathActive.pathId,
      mangaName: name,
      mangaPath: path.join(tempDir, 'library', name),
      title: name,
      chapterCount: 0,
    }
  })
  libMangas.push({
    mediaId: libMedia.mediaId,
    pathId: libPathDeleted.pathId,
    mangaName: 'ci27lib000-deleted-path',
    mangaPath: path.join(tempDir, 'library', 'deleted-path'),
    title: 'ci27lib000-deleted-path',
    chapterCount: 0,
  })
  await prisma.manga.createMany({ data: libMangas })

  const libStart = performance.now()
  const libPage1 = await requestText(`/api/opds/libraries/${libMedia.mediaId}`, { auth })
  const libPage1Ms = performance.now() - libStart
  expectStatus(libPage1, 200, 'libraries page 1')
  assert.ok(libPage1.text.includes('<opensearch:totalResults>35</opensearch:totalResults>'))
  assert.ok(libPage1.text.includes('<opensearch:startIndex>1</opensearch:startIndex>'))
  const libTitles1 = entryTitles(libPage1.text)
  assert.equal(libTitles1.length, 30)
  assert.equal(libTitles1[0], 'ci27lib001')
  assert.equal(libTitles1[29], 'ci27lib030')
  assert.ok(!libTitles1.includes('ci27lib000-deleted-path'), 'deleted path must be excluded')
  assert.ok(!libPage1.text.includes('ci27lib000-deleted-path'))

  const libStart2 = performance.now()
  const libPage2 = await requestText(`/api/opds/libraries/${libMedia.mediaId}?page=2`, { auth })
  const libPage2Ms = performance.now() - libStart2
  expectStatus(libPage2, 200, 'libraries page 2')
  assert.ok(libPage2.text.includes('<opensearch:totalResults>35</opensearch:totalResults>'))
  assert.ok(libPage2.text.includes('<opensearch:startIndex>31</opensearch:startIndex>'))
  const libTitles2 = entryTitles(libPage2.text)
  assert.deepEqual(libTitles2, ['ci27lib031', 'ci27lib032', 'ci27lib033', 'ci27lib034', 'ci27lib035'])
  assert.ok(libPage1Ms < 5000, `libraries page 1 took ${libPage1Ms.toFixed(1)}ms`)
  assert.ok(libPage2Ms < 5000, `libraries page 2 took ${libPage2Ms.toFixed(1)}ms`)

  // 给最后一次异步进度写入留出 debounce + 落库时间，避免清理夹具时仍有定时器。
  if (progressRequests > 0) {
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }

  console.log(
    `[issue27-ci] PSE 0-based + lastRead sync + Range/HEAD/416 + libraries pagination OK ` +
      `(libraries: page1=${libPage1Ms.toFixed(1)}ms, page2=${libPage2Ms.toFixed(1)}ms, cbz=${cbzLength}B)`
  )
} finally {
  if (prisma) {
    if (admin) {
      await prisma.latest.deleteMany({ where: { userId: admin.userId } }).catch(() => {})
      await prisma.history.deleteMany({ where: { userId: admin.userId } }).catch(() => {})
    }
    if (chapterIds.length) {
      await prisma.latest.deleteMany({ where: { chapterId: { in: chapterIds } } }).catch(() => {})
      await prisma.history.deleteMany({ where: { chapterId: { in: chapterIds } } }).catch(() => {})
      await prisma.compress.deleteMany({ where: { chapterId: { in: chapterIds } } }).catch(() => {})
      await prisma.chapter.deleteMany({ where: { chapterId: { in: chapterIds } } }).catch(() => {})
    }
    if (mediaIds.length) {
      await prisma.manga.deleteMany({ where: { mediaId: { in: mediaIds } } }).catch(() => {})
    }
    if (pathIds.length) {
      await prisma.path.deleteMany({ where: { pathId: { in: pathIds } } }).catch(() => {})
    }
    if (mediaIds.length) {
      await prisma.media.deleteMany({ where: { mediaId: { in: mediaIds } } }).catch(() => {})
    }
    if (tokenRow) {
      await prisma.token.deleteMany({ where: { tokenId: tokenRow.tokenId } }).catch(() => {})
    }
    if (admin) {
      await prisma.user.deleteMany({ where: { userId: admin.userId } }).catch(() => {})
    }
    await prisma.$disconnect().catch(() => {})
  }
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}
