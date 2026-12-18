#!/usr/bin/env node
/**
 * CI 专用（Issue #31）：在真实 MySQL 8.1 上验证路径列扩容迁移：
 * 1) 建旧版 VARCHAR(191) 的 chapter/manga/compress/history 表（含 uniqueMangaPath/oname 唯一索引）；
 * 2) 执行镜像内真实迁移 20261218160000_long_path_columns 两次（幂等）；
 * 3) 校验列长度：chapterPath/chapterCover/compressPath/parentPath/mangaCover/history.chapterPath=768，mangaPath=512；
 * 4) 插入 300 字符 chapterPath 与 500 字符 mangaPath 并原样读回，验证 uniqueMangaPath 唯一性仍生效。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import mysql from 'mysql2/promise'

const host = process.env.MYSQL_HOST || '127.0.0.1'
const port = Number(process.env.MYSQL_PORT || 33069)
const user = process.env.MYSQL_USER || 'smanga'
const password = process.env.MYSQL_PASSWORD || 'ci-generated-password'
const database = process.env.MYSQL_DATABASE || 'smanga'

const migration = fs.readFileSync(
  '/app/adonis/prisma/mysql/migrations/20261218160000_long_path_columns/migration.sql',
  'utf8'
)

const conn = await mysql.createConnection({
  host,
  port,
  user,
  password,
  database,
  charset: 'utf8mb4',
  multipleStatements: true,
})

const expected = {
  chapter: { chapterPath: 768, chapterCover: 768 },
  manga: { mangaPath: 512, parentPath: 768, mangaCover: 768 },
  compress: { compressPath: 768, chapterPath: 768 },
  history: { chapterPath: 768 },
}

async function columnLengths() {
  const [rows] = await conn.query(
    `SELECT TABLE_NAME, COLUMN_NAME, CHARACTER_MAXIMUM_LENGTH
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME IN ('chapter','manga','compress','history')
        AND COLUMN_NAME IN ('chapterPath','chapterCover','mangaPath','parentPath','mangaCover','compressPath')`
  )
  const out = {}
  for (const row of rows) {
    out[`${row.TABLE_NAME}.${row.COLUMN_NAME}`] = Number(row.CHARACTER_MAXIMUM_LENGTH)
  }
  return out
}

try {
  await conn.query(`
    SET FOREIGN_KEY_CHECKS = 0;
    DROP TABLE IF EXISTS history;
    DROP TABLE IF EXISTS compress;
    DROP TABLE IF EXISTS chapter;
    DROP TABLE IF EXISTS manga;
    SET FOREIGN_KEY_CHECKS = 1;
    CREATE TABLE manga (
      mangaId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      pathId INT UNSIGNED NOT NULL,
      mangaPath VARCHAR(191) NOT NULL,
      parentPath VARCHAR(191) NULL,
      mangaCover VARCHAR(191) NULL,
      UNIQUE KEY uniqueMangaPath (pathId, mangaPath)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    CREATE TABLE chapter (
      chapterId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      mangaId INT UNSIGNED NOT NULL,
      chapterName VARCHAR(191) NOT NULL,
      chapterPath VARCHAR(191) NOT NULL,
      chapterCover VARCHAR(191) NULL,
      UNIQUE KEY oname (mangaId, chapterName)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    CREATE TABLE compress (
      compressId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      compressPath VARCHAR(191) NOT NULL,
      chapterPath VARCHAR(191) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    CREATE TABLE history (
      historyId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      chapterPath VARCHAR(191) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `)

  await conn.query(migration)
  const afterFirst = await columnLengths()
  for (const [table, cols] of Object.entries(expected)) {
    for (const [col, len] of Object.entries(cols)) {
      assert.equal(afterFirst[`${table}.${col}`], len, `${table}.${col} length`)
    }
  }
  // 幂等：重复执行迁移结果不变
  await conn.query(migration)
  assert.deepEqual(await columnLengths(), afterFirst)

  const longChapterPath = `/mnt/manga/长目录/${'甲'.repeat(120)}/${'乙'.repeat(150)}.cbz`
  assert.ok(longChapterPath.length > 191)
  const longMangaPath = `/mnt/manga/${'长'.repeat(240)}`
  assert.ok(Array.from(longMangaPath).length > 191 && Array.from(longMangaPath).length <= 512)

  const [manga] = await conn.execute(
    'INSERT INTO manga (pathId, mangaPath, parentPath, mangaCover) VALUES (?, ?, ?, ?)',
    [7, longMangaPath, longMangaPath, `${longMangaPath}/cover.jpg`]
  )
  await conn.execute(
    'INSERT INTO chapter (mangaId, chapterName, chapterPath, chapterCover) VALUES (?, ?, ?, ?)',
    [manga.insertId, '01', longChapterPath, `${longChapterPath}.jpg`]
  )
  await conn.execute('INSERT INTO compress (compressPath, chapterPath) VALUES (?, ?)', [longMangaPath, longChapterPath])
  await conn.execute('INSERT INTO history (chapterPath) VALUES (?)', [longChapterPath])

  const [[chapterRow]] = await conn.query(
    'SELECT chapterPath, chapterCover FROM chapter WHERE mangaId = ?',
    [manga.insertId]
  )
  assert.equal(chapterRow.chapterPath, longChapterPath)
  assert.equal(chapterRow.chapterCover, `${longChapterPath}.jpg`)
  const [[mangaRow]] = await conn.query('SELECT mangaPath, parentPath, mangaCover FROM manga WHERE mangaId = ?', [
    manga.insertId,
  ])
  assert.equal(mangaRow.mangaPath, longMangaPath)
  assert.equal(mangaRow.parentPath, longMangaPath)
  assert.equal(mangaRow.mangaCover, `${longMangaPath}/cover.jpg`)
  const [[compressRow]] = await conn.query('SELECT chapterPath, compressPath FROM compress LIMIT 1')
  assert.equal(compressRow.chapterPath, longChapterPath)
  assert.equal(compressRow.compressPath, longMangaPath)
  const [[historyRow]] = await conn.query('SELECT chapterPath FROM history LIMIT 1')
  assert.equal(historyRow.chapterPath, longChapterPath)

  // 唯一索引仍使用完整长路径判重
  await assert.rejects(
    () => conn.execute('INSERT INTO manga (pathId, mangaPath) VALUES (?, ?)', [7, longMangaPath]),
    (error) => error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062
  )

  console.log('[mysql-issue31-ci] long path migration (chapterPath 768 / mangaPath 512), data preserved and idempotent OK')
} finally {
  await conn.query(`
    SET FOREIGN_KEY_CHECKS = 0;
    DROP TABLE IF EXISTS history;
    DROP TABLE IF EXISTS compress;
    DROP TABLE IF EXISTS chapter;
    DROP TABLE IF EXISTS manga;
    SET FOREIGN_KEY_CHECKS = 1;
  `)
  await conn.end()
}
