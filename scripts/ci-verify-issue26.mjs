#!/usr/bin/env node
/**
 * CI 专用（Issue #26）：验证最终镜像内的 VARCHAR(191) 截断与按 chapterName 去重逻辑。
 */
import assert from 'node:assert/strict'
import ScanMangaJob from './app/services/scan_manga_job.js'
import { buildChapterSyncPlan } from './app/services/scan/scan_chapter_plan.js'
import { normalize_chapter_name_key, truncate_varchar } from './app/utils/varchar.js'

const scanJob = ScanMangaJob.prototype
const chapterSubtitle = (chapterName, fallback = '') =>
  scanJob.chapter_subtitle.call({}, chapterName, fallback)
const toStored = (item) => item.chapterPath

// Issue #33: chapter.subTitle 搜索键扩到 768，不再按 191 截断；
// 章节名 chapterName 因 oname 唯一索引仍保持 191 上限（见下方 base）。
const widenedSubtitle = Array.from(chapterSubtitle('長'.repeat(103))).length
assert.ok(widenedSubtitle > 191, `expected >191, got ${widenedSubtitle}`)
assert.ok(widenedSubtitle <= 768, `expected <=768, got ${widenedSubtitle}`)
assert.ok(Array.from(chapterSubtitle('第'.repeat(275))).length <= 768)
assert.equal(chapterSubtitle('', '章'.repeat(250)).length, 250)
assert.equal(truncate_varchar('😀'.repeat(200)), '😀'.repeat(191))
assert.equal(normalize_chapter_name_key('  ＡＢＣ 10  '), 'abc 10')
assert.equal(normalize_chapter_name_key('Café'), 'cafe')

const existingPlan = buildChapterSyncPlan(
  [
    { chapterName: 'Chapter 10', chapterPath: '/m/Chapter 10.zip', chapterType: 'zip' },
    { chapterName: '  chapter 10 ', chapterPath: '/m/Chapter 10.jpg', chapterType: 'other' },
    { chapterName: 'Chapter 11', chapterPath: '/m/Chapter 11.cbz', chapterType: 'zip' },
  ],
  [
    { chapterId: 100, chapterName: 'Chapter 10', chapterPath: '/m/Chapter 10.cbz', chapterType: 'zip' },
    { chapterId: 101, chapterName: 'Chapter 99', chapterPath: '/m/Chapter 99.cbz', chapterType: 'zip' },
  ],
  toStored
)

assert.deepEqual(
  existingPlan.newChapters.map((entry) => entry.storedPath),
  ['/m/Chapter 11.cbz']
)
assert.equal(existingPlan.existingNameConflicts.length, 2)
assert.deepEqual(
  existingPlan.deletedChapters.map((chapter) => chapter.chapterId),
  [101]
)
assert.equal(existingPlan.scanned.length, 1)

const batchPlan = buildChapterSyncPlan(
  [
    { chapterName: 'Chapter 10', chapterPath: '/m/Chapter 10.cbz', chapterType: 'zip', fileSize: 500 },
    { chapterName: ' chapter 10 ', chapterPath: '/m/Chapter 10.zip', chapterType: 'zip', fileSize: 900 },
    { chapterName: 'CHAPTER 10', chapterPath: '/m/Chapter 10.jpg', chapterType: 'other', fileSize: 99999 },
    { chapterName: 'Chapter 11', chapterPath: '/m/Chapter 11', chapterType: 'img', isDirectory: true },
    { chapterName: 'Chapter 11', chapterPath: '/m/Chapter 11.pdf', chapterType: 'pdf', fileSize: 99999 },
  ],
  [],
  toStored
)

assert.deepEqual(
  batchPlan.newChapters.map((entry) => entry.storedPath),
  ['/m/Chapter 10.zip', '/m/Chapter 11']
)
assert.equal(batchPlan.duplicateScannedNames.length, 3)
assert.equal(batchPlan.scanned.length, 2)

const base = '长'.repeat(191)
const truncPlan = buildChapterSyncPlan(
  [
    { chapterName: `${base}甲`, chapterPath: '/m/a.cbz', chapterType: 'zip' },
    { chapterName: `${base}乙`, chapterPath: '/m/b.cbz', chapterType: 'zip' },
  ],
  [],
  toStored
)

assert.equal(truncPlan.newChapters.length, 1)
assert.equal(truncPlan.newChapters[0].storedName, base)
assert.equal(truncPlan.duplicateScannedNames.length, 1)
assert.equal(truncPlan.newChapters[0].nameKey, normalize_chapter_name_key(base))

console.log('[issue26-ci] varchar(191) truncation, chapterName dedup and existing-row protection OK')
