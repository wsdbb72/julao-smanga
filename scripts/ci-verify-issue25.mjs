#!/usr/bin/env node
/**
 * CI 专用（Issue #25）：验证最终镜像内 ScanMangaJob.chapter_index 在
 * `.smanga/meta.json` 的 chapters 为数字时回退到章节名解析，且损坏的章节项不会抛错。
 */
import assert from 'node:assert/strict'
import ScanMangaJob from './app/services/scan_manga_job.js'
import { findMetaChapterIndex, getMetaChapterEntries } from './app/utils/chapter_meta.js'

const scanJob = ScanMangaJob.prototype
const chapterIndex = (meta, chapterName) =>
  scanJob.chapter_index.call(
    {
      meta,
      nonNumericChapterCounter: null,
      chapter_number: scanJob.chapter_number,
    },
    chapterName
  )

const numericMeta = JSON.parse('{"chapters":1285}')
assert.deepEqual(getMetaChapterEntries(numericMeta), [])
assert.equal(findMetaChapterIndex(numericMeta, '第69话'), -1)
assert.equal(chapterIndex(numericMeta, '第69话'), '00069')
assert.equal(chapterIndex(numericMeta, '第42.5话'), '00042.5')

const malformedMeta = {
  chapters: [{ chapterName: '第1话' }, null, 3, { title: '第2话' }, { name: '第3话' }],
}
assert.deepEqual(getMetaChapterEntries(malformedMeta), [
  { index: 0, title: '第1话' },
  { index: 3, title: '第2话' },
  { index: 4, title: '第3话' },
])
assert.equal(chapterIndex(malformedMeta, '第1话'), '00000')
assert.equal(chapterIndex(malformedMeta, '第2话'), '00003')
assert.equal(chapterIndex(malformedMeta, '第3话'), '00004')
assert.equal(chapterIndex(malformedMeta, '第4话'), '00004')

console.log('[issue25-ci] non-array chapters fallback and malformed chapter array guard OK')
