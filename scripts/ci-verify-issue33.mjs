#!/usr/bin/env node
/**
 * CI 专用（Issue #33）：验证搜索多字段 OR、subTitle 扩 768 与扫描补齐逻辑。
 * - 编译后的 search_conditions 工具：OR 条件结构与别名合并/截断；
 * - 控制器不再只依赖 subTitle，改用 mangaName/title/subTitle 或 chapterName/subTitle；
 * - scan_manga_job 新建/重扫写入 768 上限的 subTitle（保留旧别名）；
 * - MySQL schema 两处 subTitle 为 VARCHAR(768)，三套 migration 存在。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  build_search_subtitle,
  chapter_search_conditions,
  manga_search_conditions,
  merge_search_subtitle,
} from './app/utils/search_conditions.js'
import { VARCHAR_SUBTITLE_MAX } from './app/utils/varchar.js'

const root = path.dirname(fileURLToPath(import.meta.url))

assert.deepEqual(manga_search_conditions('烙印'), [
  { mangaName: { contains: '烙印' } },
  { title: { contains: '烙印' } },
  { subTitle: { contains: '烙印' } },
])
assert.deepEqual(chapter_search_conditions('第1话'), [
  { chapterName: { contains: '第1话' } },
  { subTitle: { contains: '第1话' } },
])
assert.equal(VARCHAR_SUBTITLE_MAX, 768)
assert.equal(build_search_subtitle('秘密教学', '秘密教学', '祕密教學'), '秘密教学/祕密教學')
assert.equal(build_search_subtitle('위험한 거래'), '위험한 거래')
assert.equal(
  merge_search_subtitle('A Wonderful New World', ['美丽新世界', '美丽新世界', '美麗新世界']),
  'A Wonderful New World/美丽新世界/美麗新世界'
)
assert.equal(merge_search_subtitle('原名/别名', ['新名', '新名']), '原名/别名/新名')
assert.equal(
  Array.from(build_search_subtitle('秘'.repeat(900), '秘'.repeat(900))).length,
  VARCHAR_SUBTITLE_MAX
)

const searchesJs = fs.readFileSync(path.join(root, 'app/controllers/searches_controller.js'), 'utf8')
assert.ok(searchesJs.includes('manga_search_conditions'), 'searches mangas must use manga_search_conditions')
assert.ok(
  searchesJs.includes('chapter_search_conditions'),
  'searches chapters must use chapter_search_conditions'
)
assert.ok(
  !searchesJs.includes('subTitle: {'),
  'searches controller must not depend on subTitle-only matching'
)

const mangaJs = fs.readFileSync(path.join(root, 'app/controllers/manga_controller.js'), 'utf8')
assert.ok(mangaJs.includes('manga_search_conditions'), 'manga keyWord search must OR mangaName/title/subTitle')

const chaptersJs = fs.readFileSync(
  path.join(root, 'app/controllers/chapters_controller.js'),
  'utf8'
)
assert.ok(chaptersJs.includes('chapter_search_conditions'), 'chapter keyWord search must OR chapterName/subTitle')

const scanJs = fs.readFileSync(path.join(root, 'app/services/scan_manga_job.js'), 'utf8')
assert.ok(scanJs.includes('build_search_subtitle'), 'scan must build widened search subtitle')
assert.ok(scanJs.includes('merge_search_subtitle'), 'scan must merge existing subtitle aliases')
assert.ok(scanJs.includes('ensure_existing_search_subtitle'), 'scan must backfill existing manga subtitle')
assert.ok(scanJs.includes('VARCHAR_SUBTITLE_MAX'), 'scan must use the widened subtitle limit')

const mysqlSchema = fs.readFileSync(path.join(root, 'prisma/mysql/schema.prisma'), 'utf8')
const widened = mysqlSchema.match(/subTitle\s+String\?\s+@db\.VarChar\(768\)/g) || []
assert.equal(widened.length, 2, 'chapter.subTitle and manga.subTitle must be VARCHAR(768)')

for (const provider of ['mysql', 'pgsql', 'sqlite']) {
  const migration = path.join(
    root,
    `prisma/${provider}/migrations/20261219030000_widen_search_subtitle/migration.sql`
  )
  assert.ok(fs.existsSync(migration), `missing ${provider} migration`)
  if (provider === 'mysql') {
    const sql = fs.readFileSync(migration, 'utf8')
    assert.match(sql, /ALTER TABLE `chapter`[\s\S]*`subTitle` VARCHAR\(768\)/)
    assert.match(sql, /ALTER TABLE `manga`[\s\S]*`subTitle` VARCHAR\(768\)/)
  }
}

console.log('[issue33-ci] search OR + widened subtitle + scan backfill OK')
