#!/usr/bin/env node
/**
 * CI 专用（Issue #29）：验证最终镜像内 ZIP 读取全部改用 unzipper 分段/流式读取，
 * 不再使用 AdmZip / readFileSync 整读 >2GiB 文件；并构造 >2GiB 稀疏 ZIP 实测：
 * count_zip_images、extract_cover、extract_metadata、extractCoverAndMetadata、
 * extractFirstImageSyncOrder、unzipFile 与 extract_chapter_archive('zip')，
 * 同时验证损坏的 >2GiB 归档安全降级不抛错。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import {
  count_zip_images,
  extractCoverAndMetadata,
  extractFirstImageSync,
  extractFirstImageSyncOrder,
  extract_cover,
  extract_metadata,
  unzipFile,
} from './app/utils/unzip.js'
import { extract_chapter_archive } from './app/services/chapter_archive_service.js'

const require = createRequire(import.meta.url)
const AdmZip = require('adm-zip')
const TWO_GIB = 2 * 1024 * 1024 * 1024

const compiled = fs.readFileSync(new URL('./app/utils/unzip.js', import.meta.url), 'utf8')
assert.ok(!compiled.includes('AdmZip'), 'compiled unzip.js must not reference AdmZip')
assert.ok(!compiled.includes('adm-zip'), 'compiled unzip.js must not require adm-zip')
assert.ok(!/\breadFileSync\b/.test(compiled), 'compiled unzip.js must not call readFileSync')
assert.ok(compiled.includes('unzipper.Open.file'), 'compiled unzip.js must use unzipper.Open.file')

/** 将普通 zip 的本地条目与中央目录整体后移，生成 >2GiB 的稀疏 zip。 */
function writeSparseShiftedZip(sourceZip, targetZip, shift) {
  const buffer = fs.readFileSync(sourceZip)
  const eocdPos = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocdPos < 0) throw new Error('EOCD not found')
  const cdSize = buffer.readUInt32LE(eocdPos + 12)
  const cdOffset = buffer.readUInt32LE(eocdPos + 16)
  const prefix = buffer.subarray(0, cdOffset)
  const central = Buffer.from(buffer.subarray(cdOffset, cdOffset + cdSize))
  const eocd = Buffer.from(buffer.subarray(eocdPos))

  let offset = 0
  while (offset < central.length) {
    if (central.readUInt32LE(offset) !== 0x02014b50) throw new Error('central directory invalid')
    const nameLen = central.readUInt16LE(offset + 28)
    const extraLen = central.readUInt16LE(offset + 30)
    const commentLen = central.readUInt16LE(offset + 32)
    const oldLocalOffset = central.readUInt32LE(offset + 42)
    central.writeUInt32LE(oldLocalOffset + shift, offset + 42)
    offset += 46 + nameLen + extraLen + commentLen
  }

  const newCdOffset = shift + prefix.length
  eocd.writeUInt32LE(newCdOffset, 16)
  const fd = fs.openSync(targetZip, 'w')
  try {
    fs.writeSync(fd, prefix, 0, prefix.length, shift)
    fs.writeSync(fd, central, 0, central.length, newCdOffset)
    fs.writeSync(fd, eocd, 0, eocd.length, newCdOffset + central.length)
  } finally {
    fs.closeSync(fd)
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smanga-issue29-ci-'))
try {
  const smallZip = path.join(tmpDir, 'small.cbz')
  const largeZip = path.join(tmpDir, 'large.cbz')
  const zip = new AdmZip()
  zip.addFile('001.jpg', Buffer.from('first-image'))
  zip.addFile('002-cover.jpg', Buffer.from('cover-image'))
  zip.addFile('dir/003.png', Buffer.from('third-image'))
  zip.addFile('ComicInfo.xml', Buffer.from('<ComicInfo><Title>大文件回归</Title></ComicInfo>'))
  zip.writeZip(smallZip)

  writeSparseShiftedZip(smallZip, largeZip, TWO_GIB + 65536)
  assert.ok(fs.statSync(largeZip).size > TWO_GIB, 'sparse archive must exceed 2GiB logically')

  assert.equal(await count_zip_images(largeZip), 3)

  const coverPath = path.join(tmpDir, 'cover.jpg')
  assert.equal(await extract_cover(largeZip, coverPath), true)
  assert.equal(fs.readFileSync(coverPath, 'utf8'), 'cover-image')

  const firstPath = path.join(tmpDir, 'first.jpg')
  assert.equal(await extractFirstImageSync(largeZip, firstPath), true)
  assert.equal(fs.readFileSync(firstPath, 'utf8'), 'cover-image')
  const orderedPath = path.join(tmpDir, 'ordered.jpg')
  assert.equal(await extractFirstImageSyncOrder(largeZip, orderedPath), true)
  assert.equal(fs.readFileSync(orderedPath, 'utf8'), 'cover-image')

  const metadata = await extract_metadata(largeZip)
  assert.equal(metadata.ComicInfo.Title[0], '大文件回归')
  assert.equal(await extract_metadata(largeZip, 8), false)

  const combined = await extractCoverAndMetadata(largeZip, path.join(tmpDir, 'combined'))
  assert.equal(combined.coverPath, path.join(tmpDir, 'combined', '002-cover.jpg'))
  assert.equal(combined.metadata.ComicInfo.Title[0], '大文件回归')

  const unzipDir = path.join(tmpDir, 'unzipped')
  await unzipFile(largeZip, unzipDir)
  assert.equal(fs.readFileSync(path.join(unzipDir, '001.jpg'), 'utf8'), 'first-image')
  assert.equal(fs.readFileSync(path.join(unzipDir, 'dir', '003.png'), 'utf8'), 'third-image')

  const dispatchDir = path.join(tmpDir, 'dispatched')
  assert.equal(await extract_chapter_archive('zip', largeZip, dispatchDir), 'zip')
  assert.equal(fs.readFileSync(path.join(dispatchDir, '001.jpg'), 'utf8'), 'first-image')

  const broken = path.join(tmpDir, 'broken.cbz')
  const fd = fs.openSync(broken, 'w')
  try {
    fs.ftruncateSync(fd, TWO_GIB + 4096)
  } finally {
    fs.closeSync(fd)
  }
  assert.equal(await count_zip_images(broken), null)
  assert.equal(await extract_cover(broken, path.join(tmpDir, 'broken-cover.jpg')), false)
  assert.equal(await extract_metadata(broken, 1024), false)
  assert.equal(await extractFirstImageSync(broken, path.join(tmpDir, 'broken-first.jpg')), false)
  assert.deepEqual(await extractCoverAndMetadata(broken, path.join(tmpDir, 'broken-out')), {
    coverPath: null,
    metadata: {},
  })

  console.log('[issue29-ci] >2GiB sparse zip streaming read/extract and corrupt archive fallback OK')
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
