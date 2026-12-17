#!/usr/bin/env node
/**
 * CI 专用：在真实 MySQL 8.1 上验证 /opds/latest 的迁移和查询计划。
 *
 * 为什么不用完整 app 启动：上游历史 MySQL 迁移无法在空库重放（20260506 p2p 与后续迁移冲突），
 * 因此这里创建与生产一致的最小 manga/media/path 表，直接执行镜像内真实迁移文件，
 * 再对 /opds/latest 使用的 SQL 做 EXPLAIN 与结果校验。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import mysql from 'mysql2/promise'

const host = process.env.MYSQL_HOST || '127.0.0.1'
const port = Number(process.env.MYSQL_PORT || 33069)
const user = process.env.MYSQL_USER || 'smanga'
const password = process.env.MYSQL_PASSWORD || 'ci-generated-password'
const database = process.env.MYSQL_DATABASE || 'smanga'

const migration1 = fs.readFileSync(
  '/app/adonis/prisma/mysql/migrations/20261216090000_manga_latest_index/migration.sql',
  'utf8'
)
const migration2 = fs.readFileSync(
  '/app/adonis/prisma/mysql/migrations/20261216120000_manga_latest_covering_index/migration.sql',
  'utf8'
)
const migration3 = fs.readFileSync(
  '/app/adonis/prisma/mysql/migrations/20261218090000_manga_library_name_index/migration.sql',
  'utf8'
)

const conn = await mysql.createConnection({
  host,
  port,
  user,
  password,
  database,
  multipleStatements: true,
})

async function indexColumns() {
  const [rows] = await conn.query("SHOW INDEX FROM `manga` WHERE Key_name = 'idxMangaLatest'")
  return [...rows]
    .sort((a, b) => a.Seq_in_index - b.Seq_in_index)
    .map((row) => row.Column_name)
}

async function libraryIndexColumns() {
  const [rows] = await conn.query(
    "SHOW INDEX FROM `manga` WHERE Key_name = 'idxMangaLibraryName'"
  )
  return [...rows]
    .sort((a, b) => a.Seq_in_index - b.Seq_in_index)
    .map((row) => row.Column_name)
}

try {
  await conn.query(`
    DROP TABLE IF EXISTS manga;
    DROP TABLE IF EXISTS path;
    DROP TABLE IF EXISTS media;
    CREATE TABLE media (
      mediaId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      mediaName VARCHAR(191) NOT NULL,
      mediaType INT UNSIGNED NOT NULL DEFAULT 0,
      deleteFlag INT NOT NULL DEFAULT 0
    ) ENGINE=InnoDB;
    CREATE TABLE path (
      pathId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      mediaId INT UNSIGNED NOT NULL,
      pathContent VARCHAR(191) NOT NULL,
      deleteFlag INT NOT NULL DEFAULT 0
    ) ENGINE=InnoDB;
    CREATE TABLE manga (
      mangaId INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      mediaId INT UNSIGNED NOT NULL,
      pathId INT UNSIGNED NOT NULL,
      mangaName VARCHAR(191) NOT NULL,
      mangaPath VARCHAR(191) NOT NULL,
      chapterCount INT UNSIGNED NOT NULL DEFAULT 0,
      chapterUpdate DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      updateTime DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      deleteFlag INT NOT NULL DEFAULT 0
    ) ENGINE=InnoDB;
  `)

  // 依次执行镜像内的真实迁移：3 列索引 → 5 列覆盖索引，并验证可重复执行。
  await conn.query(migration1)
  assert.deepEqual(await indexColumns(), ['deleteFlag', 'chapterUpdate', 'updateTime'])
  await conn.query(migration2)
  assert.deepEqual(await indexColumns(), [
    'deleteFlag',
    'chapterUpdate',
    'updateTime',
    'mediaId',
    'pathId',
  ])
  await conn.query(migration2)
  await conn.query(migration1)
  assert.deepEqual(await indexColumns(), [
    'deleteFlag',
    'chapterUpdate',
    'updateTime',
    'mediaId',
    'pathId',
  ])
  console.log('[mysql-ci] migrations -> idxMangaLatest covering columns OK, idempotent')

  // Issue #27: 媒体库列表按 mangaName/mangaId 排序分页使用新的窄索引，迁移可重复执行。
  await conn.query(migration3)
  assert.deepEqual(await libraryIndexColumns(), [
    'mediaId',
    'deleteFlag',
    'mangaName',
    'mangaId',
    'pathId',
  ])
  await conn.query(migration3)
  assert.deepEqual(await libraryIndexColumns(), [
    'mediaId',
    'deleteFlag',
    'mangaName',
    'mangaId',
    'pathId',
  ])
  console.log('[mysql-ci] idxMangaLibraryName migration OK, idempotent')

  const [media1] = await conn.query("INSERT INTO media (mediaName) VALUES ('CI Library 1')")
  const [media2] = await conn.query("INSERT INTO media (mediaName) VALUES ('CI Library 2')")
  const [path1] = await conn.query("INSERT INTO path (mediaId, pathContent) VALUES (?, '/tmp/ci-1')", [
    media1.insertId,
  ])
  const [path2] = await conn.query("INSERT INTO path (mediaId, pathContent) VALUES (?, '/tmp/ci-2')", [
    media2.insertId,
  ])

  const total = 5000
  const rows = []
  for (let i = 1; i <= total; i++) {
    const even = i % 2 === 0
    const mediaId = even ? media1.insertId : media2.insertId
    const pathId = even ? path1.insertId : path2.insertId
    const chapterUpdate = new Date(Date.UTC(2026, 0, 1) + i * 60000)
    const updateTime = new Date(Date.UTC(2026, 0, 1) + i * 30000)
    rows.push([
      mediaId,
      pathId,
      `CI Manga ${String(i).padStart(4, '0')}`,
      `/tmp/ci-manga-${i}`,
      1,
      chapterUpdate,
      updateTime,
    ])
  }
  for (let i = 0; i < rows.length; i += 1000) {
    await conn.query(
      'INSERT INTO manga (mediaId, pathId, mangaName, mangaPath, chapterCount, chapterUpdate, updateTime) VALUES ?',
      [rows.slice(i, i + 1000)]
    )
  }
  await conn.query(
    "INSERT INTO manga (mediaId, pathId, mangaName, mangaPath, chapterCount, deleteFlag) VALUES (?, ?, 'CI Deleted Manga', '/tmp/ci-deleted', 1, 1)",
    [media1.insertId, path1.insertId]
  )

  const adminMedia = [media1.insertId, media2.insertId]
  const adminPaths = [path1.insertId, path2.insertId]
  const viewerMedia = [media1.insertId]

  const listSql = (mediaIds, limit = 30) => `SELECT m.\`mangaId\` AS \`mangaId\`, m.\`mangaName\` AS \`mangaName\`
    FROM \`manga\` AS m FORCE INDEX (\`idxMangaLatest\`)
    WHERE m.\`deleteFlag\` = 0
      AND m.\`mediaId\` IN (${mediaIds.join(',')})
      AND m.\`pathId\` IN (${adminPaths.join(',')})
    ORDER BY m.\`chapterUpdate\` DESC, m.\`updateTime\` DESC
    LIMIT ${limit} OFFSET 0`

  const countSql = (mediaIds) => `SELECT COUNT(*) AS \`total\`
    FROM \`manga\` AS m FORCE INDEX (\`idxMangaLatest\`)
    WHERE m.\`deleteFlag\` = 0
      AND m.\`mediaId\` IN (${mediaIds.join(',')})
      AND m.\`pathId\` IN (${adminPaths.join(',')})`

  const [listExplain] = await conn.query(`EXPLAIN ${listSql(adminMedia)}`)
  console.log('[mysql-ci] list EXPLAIN:', JSON.stringify(listExplain))
  assert.equal(String(listExplain[0]?.key || '').toLowerCase(), 'idxmangalatest')
  assert.ok(!/filesort|temporary/i.test(listExplain[0]?.Extra || ''), `list Extra=${listExplain[0]?.Extra}`)

  const [countExplain] = await conn.query(`EXPLAIN ${countSql(adminMedia)}`)
  console.log('[mysql-ci] count EXPLAIN:', JSON.stringify(countExplain))
  assert.equal(String(countExplain[0]?.key || '').toLowerCase(), 'idxmangalatest')
  assert.ok(!/filesort|temporary/i.test(countExplain[0]?.Extra || ''), `count Extra=${countExplain[0]?.Extra}`)

  const [adminList] = await conn.query(listSql(adminMedia))
  const [[adminCount]] = await conn.query(countSql(adminMedia))
  assert.equal(adminList.length, 30)
  assert.equal(adminList[0].mangaName, 'CI Manga 5000')
  assert.equal(adminList[1].mangaName, 'CI Manga 4999')
  assert.equal(Number(adminCount.total), 5000)

  const [viewerList] = await conn.query(listSql(viewerMedia))
  const [[viewerCount]] = await conn.query(countSql(viewerMedia))
  assert.equal(viewerList.length, 30)
  assert.equal(viewerList[0].mangaName, 'CI Manga 5000')
  assert.equal(viewerList[1].mangaName, 'CI Manga 4998')
  assert.ok(!viewerList.some((row) => row.mangaName === 'CI Manga 4999'))
  assert.equal(Number(viewerCount.total), 2500)

  // Issue #27: /opds/libraries/:mediaId 窄列排序分页（按当前 mediaId 取活跃 pathId +
  // MySQL 显式 FORCE INDEX(idxMangaLibraryName)，保证顺序扫描且无 filesort）。
  const libraryListSql = `SELECT m.\`mangaId\` AS \`mangaId\`, m.\`mangaName\` AS \`mangaName\`
    FROM \`manga\` AS m FORCE INDEX (\`idxMangaLibraryName\`)
    WHERE m.\`mediaId\` = ${media1.insertId}
      AND m.\`deleteFlag\` = 0
      AND m.\`pathId\` IN (${path1.insertId})
    ORDER BY m.\`mangaName\` ASC, m.\`mangaId\` ASC
    LIMIT 30 OFFSET 0`
  const [libraryExplain] = await conn.query(`EXPLAIN ${libraryListSql}`)
  console.log('[mysql-ci] library list EXPLAIN:', JSON.stringify(libraryExplain))
  assert.equal(String(libraryExplain[0]?.key || '').toLowerCase(), 'idxmangalibraryname')
  assert.ok(
    !/filesort|temporary/i.test(libraryExplain[0]?.Extra || ''),
    `library list Extra=${libraryExplain[0]?.Extra}`
  )
  const [libraryList] = await conn.query(libraryListSql)
  assert.equal(libraryList.length, 30)
  assert.equal(libraryList[0].mangaName, 'CI Manga 0002')
  assert.equal(libraryList[29].mangaName, 'CI Manga 0060')
  assert.ok(Number(libraryList[0].mangaId) > 0)

  const libraryCountSql = `SELECT COUNT(*) AS \`total\`
    FROM \`manga\` AS m FORCE INDEX (\`idxMangaLibraryName\`)
    WHERE m.\`mediaId\` = ${media1.insertId}
      AND m.\`deleteFlag\` = 0
      AND m.\`pathId\` IN (${path1.insertId})`
  const [libraryCountExplain] = await conn.query(`EXPLAIN ${libraryCountSql}`)
  console.log('[mysql-ci] library count EXPLAIN:', JSON.stringify(libraryCountExplain))
  assert.equal(String(libraryCountExplain[0]?.key || '').toLowerCase(), 'idxmangalibraryname')
  assert.ok(
    !/filesort|temporary/i.test(libraryCountExplain[0]?.Extra || ''),
    `library count Extra=${libraryCountExplain[0]?.Extra}`
  )
  const [[libraryCount]] = await conn.query(libraryCountSql)
  assert.equal(Number(libraryCount.total), 2500)

  console.log('[mysql-ci] MySQL 8.1 migrations + latest/library index EXPLAIN + result checks passed')
} finally {
  await conn.end()
}
