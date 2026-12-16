#!/usr/bin/env node
/**
 * CI 专用：验证最终镜像内 build/app/utils/chapter_order.js 的数值/自然章节排序。
 * 覆盖 Issue #22 的 varchar 字典序场景（1, 10, 100, 101, 11, 110, 2）、小数、
 * 带段后缀的章节号、非数字/空值，以及正反序和稳定兜底。
 */
import assert from 'node:assert/strict'
import { compare_chapter_order, sort_chapter_rows } from './app/utils/chapter_order.js'

const rows = [
  { chapterId: 1, chapterNumber: '1', chapterName: '第001话' },
  { chapterId: 2, chapterNumber: '2', chapterName: '第002话' },
  { chapterId: 3, chapterNumber: '10', chapterName: '第010话' },
  { chapterId: 4, chapterNumber: '11', chapterName: '第011话' },
  { chapterId: 5, chapterNumber: '00042.5', chapterName: '第42.5话' },
  { chapterId: 6, chapterNumber: '051-100 段01', chapterName: '051-100 段01' },
  { chapterId: 7, chapterNumber: '051-100 段02', chapterName: '051-100 段02' },
  { chapterId: 8, chapterNumber: '100', chapterName: '第100话' },
  { chapterId: 9, chapterNumber: '101', chapterName: '第101话' },
  { chapterId: 10, chapterNumber: '110', chapterName: '第110话' },
  { chapterId: 11, chapterNumber: '番外', chapterName: '番外篇' },
  { chapterId: 12, chapterNumber: null, chapterName: '未编号番外' },
]

assert.deepEqual(
  sort_chapter_rows(rows).map((row) => row.chapterId),
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  'ascending chapter order must be numeric/natural, not varchar lexicographic'
)

assert.deepEqual(
  sort_chapter_rows(rows, 'desc').map((row) => row.chapterId),
  [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 11, 12],
  'descending chapter order must keep numbered chapters first and non-numeric/empty last'
)

assert.ok(
  compare_chapter_order(
    { chapterId: 22, chapterNumber: '12', chapterName: '第012话 下' },
    { chapterId: 21, chapterNumber: '12', chapterName: '第012话 下' }
  ) > 0,
  'equal chapter numbers/names must use deterministic chapterId tie-breaker'
)

console.log('[chapter-order-ci] Issue #22 numeric/natural chapter ordering OK')
