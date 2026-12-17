#!/usr/bin/env node
/**
 * CI 专用（Issue #28）：在真实 MySQL 8.1 + utf8mb4_unicode_ci 上验证 oname 冲突恢复。
 *
 * 1) 建一张 chapterName COLLATE utf8mb4_unicode_ci + UNIQUE KEY oname 的最小 chapter 表；
 * 2) 证明不同 emoji 在真实 MySQL 判等并触发 ER_DUP_ENTRY；
 * 3) 用镜像内编译后的 helper 经 mysql2 适配器插入，验证追加后缀保留章节；
 * 4) 覆盖同批多个 emoji-only 章节、191 字符长名称后缀不被截断。
 */
import assert from 'node:assert/strict'
import mysql from 'mysql2/promise'
import {
  create_chapter_with_name_disambiguation,
  insert_chapter_rows_with_name_recovery,
  is_oname_unique_error,
} from './app/utils/chapter_name_collision.js'

const host = process.env.MYSQL_HOST || '127.0.0.1'
const port = Number(process.env.MYSQL_PORT || 33069)
const user = process.env.MYSQL_USER || 'smanga'
const password = process.env.MYSQL_PASSWORD || 'ci-generated-password'
const database = process.env.MYSQL_DATABASE || 'smanga'

const conn = await mysql.createConnection({
  host,
  port,
  user,
  password,
  database,
  charset: 'utf8mb4',
  multipleStatements: true,
})

function toPrismaError(error) {
  if (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062) {
    const match = /for key ['`]([^'`]+)['`]/i.exec(String(error.message || ''))
    const rawKey = match?.[1] || 'oname'
    const key = rawKey.includes('.') ? rawKey.split('.').pop() : rawKey
    return Object.assign(
      new Error(`Unique constraint failed on the constraint: \`${key}\``),
      { code: 'P2002', meta: { constraint: key, target: key } }
    )
  }
  return error
}

async function createOne(data) {
  try {
    await conn.execute(
      'INSERT INTO ci_chapter_issue28 (mangaId, chapterName, chapterPath) VALUES (?, ?, ?)',
      [data.mangaId, data.chapterName, data.chapterPath]
    )
    return { ...data }
  } catch (error) {
    throw toPrismaError(error)
  }
}

async function createMany(dataList) {
  try {
    await conn.query(
      'INSERT INTO ci_chapter_issue28 (mangaId, chapterName, chapterPath) VALUES ?',
      [dataList.map((data) => [data.mangaId, data.chapterName, data.chapterPath])]
    )
  } catch (error) {
    throw toPrismaError(error)
  }
}

async function rowsFor(mangaId) {
  const [rows] = await conn.query(
    'SELECT chapterId, mangaId, chapterName, chapterPath FROM ci_chapter_issue28 WHERE mangaId = ? ORDER BY chapterId',
    [mangaId]
  )
  return rows
}

try {
  await conn.query(`
    DROP TABLE IF EXISTS ci_chapter_issue28;
    CREATE TABLE ci_chapter_issue28 (
      chapterId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      mangaId INT UNSIGNED NOT NULL,
      chapterName VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
      chapterPath VARCHAR(191) NOT NULL,
      UNIQUE KEY oname (mangaId, chapterName)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `)

  const [[probe]] = await conn.query(
    "SELECT ('🎀' = '🐟' COLLATE utf8mb4_unicode_ci) AS emojiEq, ('🎀 (2)' = '🐟 (2)' COLLATE utf8mb4_unicode_ci) AS suffixEq"
  )
  console.log('[issue28-mysql-ci] collation probe:', JSON.stringify(probe))
  assert.equal(Number(probe.emojiEq), 1, 'utf8mb4_unicode_ci must collapse different emoji')

  // 复现 #28：已有 🎀，直接插入 🐟 触发 oname P2002。
  await createOne({ mangaId: 493, chapterName: '🎀', chapterPath: '/m/cos/🎀.cbz' })
  let directError = null
  try {
    await createOne({ mangaId: 493, chapterName: '🐟', chapterPath: '/m/cos/🐟.cbz' })
  } catch (error) {
    directError = error
  }
  assert.equal(is_oname_unique_error(directError), true)

  // 修复路径：经 helper 逐行消歧，🐟.cbz 被保留。
  const fish = await create_chapter_with_name_disambiguation({
    data: { mangaId: 493, chapterName: '🐟', chapterPath: '/m/cos/🐟.cbz' },
    create: createOne,
    warn: () => {},
  })
  assert.ok(fish.ok && fish.renamed, '🐟 must be inserted with a disambiguated name')
  assert.equal(fish.data.chapterPath, '/m/cos/🐟.cbz')
  assert.notEqual(fish.data.chapterName, '🐟')

  // 第二个纯 emoji 新章节同样能与已有名称区分，且不会与 🐟 的后缀再次冲突。
  const fish2 = await create_chapter_with_name_disambiguation({
    data: { mangaId: 493, chapterName: '🐠', chapterPath: '/m/cos/🐠.cbz' },
    create: createOne,
    warn: () => {},
  })
  assert.ok(fish2.ok && fish2.renamed, '🐠 must also be preserved')

  const rows493 = await rowsFor(493)
  assert.equal(rows493.length, 3)
  assert.equal(new Set(rows493.map((row) => row.chapterName)).size, 3)
  assert.deepEqual(rows493.map((row) => row.chapterPath).sort(), [
    '/m/cos/🎀.cbz',
    '/m/cos/🐟.cbz',
    '/m/cos/🐠.cbz',
  ].sort())

  // 同批多个不同 emoji-only 名称：createMany 整体失败，逐行 fallback 全部保留。
  const batch = await insert_chapter_rows_with_name_recovery(
    [
      { data: { mangaId: 494, chapterName: '🐟', chapterPath: '/m/cos2/🐟.cbz' } },
      { data: { mangaId: 494, chapterName: '🎀', chapterPath: '/m/cos2/🎀.cbz' } },
    ],
    { createMany, createOne, warn: () => {} }
  )
  assert.equal(batch.batchSucceeded, false)
  assert.equal(batch.inserted, 2)
  assert.equal(batch.skipped, 0)
  assert.ok(batch.renamed >= 1)
  const rows494 = await rowsFor(494)
  assert.equal(rows494.length, 2)
  assert.deepEqual(rows494.map((row) => row.chapterPath).sort(), [
    '/m/cos2/🐟.cbz',
    '/m/cos2/🎀.cbz',
  ].sort())

  // 191 字符满长度名称冲突：追加后缀后仍须不超过 191 且保留 " (2)"。
  const longExisting = '🐟'.repeat(191)
  const longIncoming = '🎠'.repeat(191)
  await createOne({ mangaId: 495, chapterName: longExisting, chapterPath: '/m/long/old.cbz' })
  let longDirectError = null
  try {
    await createOne({ mangaId: 495, chapterName: longIncoming, chapterPath: '/m/long/new.cbz' })
  } catch (error) {
    longDirectError = error
  }
  assert.equal(is_oname_unique_error(longDirectError), true)
  const longInsert = await create_chapter_with_name_disambiguation({
    data: { mangaId: 495, chapterName: longIncoming, chapterPath: '/m/long/new.cbz' },
    create: createOne,
    warn: () => {},
  })
  assert.ok(longInsert.ok && longInsert.renamed)
  assert.equal(Array.from(longInsert.data.chapterName).length, 191)
  assert.ok(longInsert.data.chapterName.endsWith(' (2)'))
  const rows495 = await rowsFor(495)
  assert.equal(rows495.length, 2)
  assert.ok(rows495.some((row) => row.chapterPath === '/m/long/new.cbz'))

  console.log(
    `[issue28-mysql-ci] utf8mb4_unicode_ci oname collision recovery OK ` +
      `(manga493=${rows493.length} rows, batch=${rows494.length} rows, long191=${Array.from(longInsert.data.chapterName).length} chars)`
  )
} finally {
  await conn.query('DROP TABLE IF EXISTS ci_chapter_issue28').catch(() => {})
  await conn.end()
}
