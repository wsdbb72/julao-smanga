#!/usr/bin/env node
/**
 * CI 专用（Issue #31）：验证长路径列扩容与不再静默截断：
 * - 编译后的 buildChapterSyncPlan 完整保留 >191 字符的 chapterPath，并对 >768 字符明确抛错；
 * - 仍按既有的 191 字符上限截断 chapterName（oname 唯一索引限制）；
 * - MySQL schema 中 chapterPath/cover 为 VARCHAR(768)、mangaPath 为 VARCHAR(512)；
 * - 迁移文件 20261218160000_long_path_columns 存在于三套 provider。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildChapterSyncPlan } from './app/services/scan/scan_chapter_plan.js'
import { assert_varchar_within, VARCHAR_191_MAX, VARCHAR_PATH_MAX } from './app/utils/varchar.js'

const root = path.dirname(fileURLToPath(import.meta.url))
const stored = (item) => item.chapterPath

const longPath =
  '/mnt/manga/本子（长篇）/ERECT TOUCH (エレクトさわる)/' +
  '[ERECT TOUCH (エレクトさわる)]PANDRA saga 3rd ignition -雷光神姫アイギスマギア- III 電子書籍限定版 (62611)/' +
  '[ERECT TOUCH (エレクトさわる)]PANDRA saga 3rd ignition -雷光神姫アイギスマギア- III 電子書籍限定版.cbz'
assert.isAbove(Array.from(longPath).length, 191)
assert.isAtMost(Array.from(longPath).length, VARCHAR_PATH_MAX)

const longName = `${'章节名'.repeat(80)}.cbz`
const scanned = [{ chapterName: longName, chapterPath: longPath, chapterType: 'zip' }]
const existing = [
  { chapterId: 421620, chapterPath: longPath, chapterName: 'old', chapterType: 'zip', picNum: 10 },
]
const plan = buildChapterSyncPlan(scanned, existing, stored)
assert.equal(plan.newChapters.length, 0)
assert.equal(plan.deletedChapters.length, 0)
assert.equal(plan.existingMatches.length, 1)
assert.equal(plan.existingMatches[0].storedPath, longPath)
assert.equal(Array.from(plan.existingMatches[0].storedName).length, VARCHAR_191_MAX)

assert.throws(
  () => buildChapterSyncPlan([{ chapterName: '01', chapterPath: `/mnt/${'x'.repeat(VARCHAR_PATH_MAX)}`, chapterType: 'zip' }], [], stored),
  /chapterPath 长度 \d+ 超过数据库上限 768 字符/
)
assert.equal(assert_varchar_within('a'.repeat(VARCHAR_PATH_MAX), VARCHAR_PATH_MAX), 'a'.repeat(VARCHAR_PATH_MAX))

const planJs = fs.readFileSync(path.join(root, 'app/services/scan/scan_chapter_plan.js'), 'utf8')
assert.ok(!planJs.includes('truncate_varchar(toStoredPath'), 'chapterPath must not be silently truncated')
assert.ok(planJs.includes('assert_varchar_within'), 'chapterPath must be validated against widened limit')

const mysqlSchema = fs.readFileSync(path.join(root, 'prisma/mysql/schema.prisma'), 'utf8')
assert.match(mysqlSchema, /chapterPath\s+String\s+@db\.VarChar\(768\)/)
assert.match(mysqlSchema, /chapterCover\s+String\?\s+@db\.VarChar\(768\)/)
assert.match(mysqlSchema, /mangaPath\s+String\s+@db\.VarChar\(512\)/)
assert.match(mysqlSchema, /parentPath\s+String\?\s+@db\.VarChar\(768\)/)
assert.match(mysqlSchema, /mangaCover\s+String\?\s+@db\.VarChar\(768\)/)

for (const provider of ['mysql', 'pgsql', 'sqlite']) {
  const migration = path.join(
    root,
    `prisma/${provider}/migrations/20261218160000_long_path_columns/migration.sql`
  )
  assert.ok(fs.existsSync(migration), `missing ${provider} migration`)
  if (provider === 'mysql') {
    const sql = fs.readFileSync(migration, 'utf8')
    assert.match(sql, /`chapterPath`\s+VARCHAR\(768\)/)
    assert.match(sql, /`mangaPath`\s+VARCHAR\(512\)/)
  }
}

console.log('[issue31-ci] long path columns (chapterPath 768 / mangaPath 512) preserve full paths and reject overflow OK')
