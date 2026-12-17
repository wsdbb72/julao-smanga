#!/usr/bin/env node
/**
 * CI 专用（Issue #28）：验证最终镜像内的 oname collation 冲突消歧逻辑。
 *
 * MySQL utf8mb4_unicode_ci 会把不同 emoji 判等，JS 侧无法完全模拟；
 * 这里用模拟该 collation 的假 store 验证：原名冲突追加 (2)/(3)、同批多个
 * emoji-only 章节全部保留、后缀不被 191 字符截断、非 oname 唯一键错误不误吞。
 */
import assert from 'node:assert/strict'
import {
  create_chapter_with_name_disambiguation,
  insert_chapter_rows_with_name_recovery,
  is_oname_unique_error,
  suffix_chapter_name,
} from './app/utils/chapter_name_collision.js'

function p2002(constraint = 'oname') {
  return Object.assign(new Error(`Unique constraint failed on the constraint: \`${constraint}\``), {
    code: 'P2002',
    meta: { constraint, target: constraint },
  })
}

function mysqlUnicodeCiKey(value) {
  return Array.from(String(value ?? ''))
    .map((character) => ((character.codePointAt(0) || 0) > 0xffff ? '😀' : character))
    .join('')
    .toLowerCase()
    .trim()
}

function makeStore(initial = []) {
  const rows = []
  const keys = new Set()
  const keyOf = (data) => `${data.mangaId ?? 1}\u0000${mysqlUnicodeCiKey(data.chapterName)}`
  const insert = (data) => {
    const key = keyOf(data)
    if (keys.has(key)) throw p2002()
    keys.add(key)
    const record = { chapterId: rows.length + 1, ...data }
    rows.push(record)
    return record
  }
  const insertMany = (dataList) => {
    const localKeys = new Set()
    for (const data of dataList) {
      const key = keyOf(data)
      if (keys.has(key) || localKeys.has(key)) throw p2002()
      localKeys.add(key)
    }
    for (const data of dataList) insert(data)
  }
  for (const row of initial) insert(row)
  return { rows, insert, insertMany }
}

assert.equal(is_oname_unique_error({ code: 'P2002', meta: { constraint: 'oname' } }), true)
assert.equal(
  is_oname_unique_error({ code: 'P2002', meta: { target: ['mangaId', 'chapterName'] } }),
  true
)
assert.equal(is_oname_unique_error({ code: 'P2002', meta: { constraint: 'chapterId' } }), false)
assert.equal(is_oname_unique_error({ code: 'P2003', meta: { constraint: 'oname' } }), false)

const longName = suffix_chapter_name('🐟'.repeat(191), 2)
assert.equal(Array.from(longName).length, 191)
assert.ok(longName.endsWith(' (2)'))

const store = makeStore([{ mangaId: 493, chapterName: '🎀', chapterPath: '/m/🎀.cbz' }])
const first = await create_chapter_with_name_disambiguation({
  data: { mangaId: 493, chapterName: '🐟', chapterPath: '/m/🐟.cbz' },
  create: store.insert,
  warn: () => {},
})
assert.ok(first.ok && first.renamed)
assert.equal(first.data.chapterName, '🐟 (2)')
assert.equal(first.data.chapterPath, '/m/🐟.cbz')

const second = await create_chapter_with_name_disambiguation({
  data: { mangaId: 493, chapterName: '🐠', chapterPath: '/m/🐠.cbz' },
  create: store.insert,
  warn: () => {},
})
assert.ok(second.ok && second.renamed)
assert.equal(second.data.chapterName, '🐠 (3)')
assert.equal(store.rows.length, 3)

const batchStore = makeStore()
const batch = await insert_chapter_rows_with_name_recovery(
  [
    { data: { mangaId: 494, chapterName: '🐟', chapterPath: '/m/🐟.cbz' } },
    { data: { mangaId: 494, chapterName: '🎀', chapterPath: '/m/🎀.cbz' } },
  ],
  { createMany: batchStore.insertMany, createOne: batchStore.insert, warn: () => {} }
)
assert.equal(batch.batchSucceeded, false)
assert.equal(batch.inserted, 2)
assert.equal(batch.renamed, 1)
assert.equal(batch.skipped, 0)
assert.deepEqual(batchStore.rows.map((row) => row.chapterPath).sort(), [
  '/m/🐟.cbz',
  '/m/🎀.cbz',
].sort())

let createCalls = 0
let nonOnameError = null
try {
  await create_chapter_with_name_disambiguation({
    data: { mangaId: 495, chapterName: 'Chapter 1', chapterPath: '/m/1.zip' },
    create: async () => {
      createCalls += 1
      throw p2002('chapterId')
    },
    warn: () => {},
  })
} catch (error) {
  nonOnameError = error
}
assert.equal(createCalls, 1)
assert.equal(nonOnameError?.meta?.constraint, 'chapterId')

console.log('[issue28-ci] oname collation collision suffix recovery (emoji / batch / 191-char) OK')
