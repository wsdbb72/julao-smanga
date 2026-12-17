#!/usr/bin/env node
/**
 * CI 专用（Issue #24）：验证最终镜像内的章节路径去重计划、PDF 页数解析和 pdfinfo。
 * 这些模块都是纯函数，不依赖数据库，适合在 docker run --entrypoint node 下自检。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import zlib from 'node:zlib'
import { normalizeChapterPathKey } from './app/utils/chapter_path.js'
import { buildChapterSyncPlan } from './app/services/scan/scan_chapter_plan.js'
import { extractPdfPageCountFromBuffer } from './app/utils/pdf_pages.js'

assert.equal(normalizeChapterPathKey('/media/manga\\ch//01/'), '/media/manga/ch/01')

const scanned = [
  { chapterName: '01', chapterPath: '/media/manga/01', chapterType: 'img' },
  { chapterName: '01 dup', chapterPath: '/media/manga/01/', chapterType: 'img' },
  { chapterName: '02', chapterPath: '/media/manga/02', chapterType: 'zip' },
]
const existing = [
  { chapterId: 1, chapterPath: '/media/manga/01', chapterType: 'img', picNum: 10 },
  { chapterId: 2, chapterPath: '/media/manga/removed', chapterType: 'img', picNum: 5 },
  { chapterId: 3, chapterPath: '/media/manga/02', chapterType: 'zip', picNum: 1 },
  { chapterId: 4, chapterPath: '/media/manga/02', chapterType: 'zip', picNum: 28 },
]
const plan = buildChapterSyncPlan(scanned, existing, (item) => item.chapterPath)
assert.equal(plan.scanned.length, 2, 'scanned chapter paths must be deduplicated')
assert.equal(plan.newChapters.length, 0, 'existing normalized paths must match')
assert.deepEqual(plan.deletedChapters.map((item) => item.chapterId), [2])
assert.deepEqual(plan.duplicateScannedKeys, ['/media/manga/01'])
assert.deepEqual(plan.duplicateExistingKeys, ['/media/manga/02'])
assert.equal(plan.existingMatches.find((match) => match.key === '/media/manga/02').existing.picNum, 28)

const pdf = Buffer.from(
  '%PDF-1.7\n1 0 obj\n<< /Type /Pages /Kids [2 0 R 3 0 R] /Count 2 >>\nendobj\n' +
    '2 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n%%EOF\n',
  'latin1'
)
assert.equal(extractPdfPageCountFromBuffer(pdf), 2, 'uncompressed PDF page count must work')

const inner = '<< /Type /Page /Parent 1 0 R >>\n<< /Type /Page /Parent 1 0 R >>\n<< /Type /Page /Parent 1 0 R >>'
const compressed = zlib.deflateSync(Buffer.from(inner, 'latin1'))
const objectStream = Buffer.concat([
  Buffer.from(
    '%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 3 /Filter /FlateDecode /Length ' + compressed.length + ' >>\nstream\n',
    'latin1'
  ),
  compressed,
  Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
])
assert.equal(extractPdfPageCountFromBuffer(objectStream), 3, 'compressed ObjStm page count must work')

let pdfinfoOutput = ''
try {
  pdfinfoOutput = execFileSync('pdfinfo', ['-v'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
} catch (error) {
  pdfinfoOutput = `${error.stdout || ''}${error.stderr || ''}`
}
assert.match(pdfinfoOutput, /pdfinfo version/i, 'poppler-utils (pdfinfo) must be installed in the image')

console.log('[issue24-ci] chapter dedup plan, PDF page parser and pdfinfo OK')
