#!/usr/bin/env node
/**
 * CI 专用（Issue #33）：真实 MySQL 8.1 验证 subTitle 扩列迁移：
 * 1) 建旧版 VARCHAR(191) 的 manga/chapter 表；
 * 2) 执行镜像内真实迁移 20261219030000_widen_search_subtitle 两次（幂等）；
 * 3) subTitle 列宽为 768；写入 600 字符 subTitle 并读回；
 * 4) 模拟多字段 OR 搜索（mangaName/title/subTitle）命中。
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
  '/app/adonis/prisma/mysql/migrations/20261219030000_widen_search_subtitle/migration.sql',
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

async function lengths() {
  const [rows] = await conn.query(
    `SELECT TABLE_NAME, COLUMN_NAME, CHARACTER_MAXIMUM_LENGTH
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME IN ('chapter', 'manga')
        AND COLUMN_NAME = 'subTitle'`
  )
  const out = {}
  for (const row of rows) out[`${row.TABLE_NAME}.${row.COLUMN_NAME}`] = Number(row.CHARACTER_MAXIMUM_LENGTH)
  return out
}

try {
  await conn.query(`
    SET FOREIGN_KEY_CHECKS = 0;
    DROP TABLE IF EXISTS chapter;
    DROP TABLE IF EXISTS manga;
    SET FOREIGN_KEY_CHECKS = 1;
    CREATE TABLE manga (
      mangaId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      mangaName VARCHAR(191) NOT NULL,
      title VARCHAR(191) NULL,
      subTitle VARCHAR(191) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    CREATE TABLE chapter (
      chapterId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      mangaId INT UNSIGNED NOT NULL,
      chapterName VARCHAR(191) NOT NULL,
      subTitle VARCHAR(191) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `)

  await conn.query(migration)
  const first = await lengths()
  assert.equal(first['manga.subTitle'], 768)
  assert.equal(first['chapter.subTitle'], 768)
  // 迁移幂等
  await conn.query(migration)
  assert.deepEqual(await lengths(), first)

  const longSub = `美丽新世界/美麗新世界/${'原'.repeat(400)}`
  const [m] = await conn.execute('INSERT INTO manga (mangaName, title, subTitle) VALUES (?, ?, ?)', [
    '美丽新世界',
    '美丽新世界',
    longSub,
  ])
  const [c] = await conn.execute('INSERT INTO chapter (mangaId, chapterName, subTitle) VALUES (?, ?, ?)', [
    m.insertId,
    '第12话 测试章节',
    '第12话 测试章节/第12話 測試章節',
  ])

  const [[mangaRow]] = await conn.query('SELECT subTitle FROM manga WHERE mangaId = ?', [m.insertId])
  assert.equal(mangaRow.subTitle, longSub)
  const [[chapterRow]] = await conn.query('SELECT subTitle FROM chapter WHERE chapterId = ?', [c.insertId])
  assert.equal(chapterRow.subTitle, '第12话 测试章节/第12話 測試章節')

  // 模拟 Issue #33 的 OR 查询：mangaName / title / subTitle 任一命中
  const [byName] = await conn.query(
    'SELECT mangaId FROM manga WHERE mangaName LIKE ? OR title LIKE ? OR subTitle LIKE ?',
    ['%美丽%', '%美丽%', '%美丽%']
  )
  assert.equal(byName.length, 1)
  const [byOldAlias] = await conn.query(
    'SELECT mangaId FROM manga WHERE mangaName LIKE ? OR title LIKE ? OR subTitle LIKE ?',
    ['%A Wonderful New World%', '%A Wonderful New World%', '%A Wonderful New World%']
  )
  assert.equal(byOldAlias.length, 0)
  const [byLongAlias] = await conn.query(
    'SELECT mangaId FROM manga WHERE mangaName LIKE ? OR title LIKE ? OR subTitle LIKE ?',
    [`%${'原'.repeat(300)}%`, `%${'原'.repeat(300)}%`, `%${'原'.repeat(300)}%`]
  )
  assert.equal(byLongAlias.length, 1)

  console.log('[mysql-issue33-ci] subTitle widened to 768, long data preserved, OR search works, migration idempotent OK')
} finally {
  await conn.query(`
    SET FOREIGN_KEY_CHECKS = 0;
    DROP TABLE IF EXISTS chapter;
    DROP TABLE IF EXISTS manga;
    SET FOREIGN_KEY_CHECKS = 1;
  `)
  await conn.end()
}
