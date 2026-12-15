#!/usr/bin/env node
/**
 * CI 专用：验证 MySQL 8.x 上 /opds/latest 的查询确实使用覆盖索引 idxMangaLatest，
 * 且不产生 Using temporary / Using filesort；同时写入端到端 HTTP 验证所需的测试数据。
 *
 * 只在 CI 的临时 MySQL 服务上运行，不要在生产库执行（会清空测试表）。
 */
import assert from 'node:assert/strict'
import mysql from 'mysql2/promise'

const host = process.env.MYSQL_HOST || '127.0.0.1'
const port = Number(process.env.MYSQL_PORT || 33069)
const user = process.env.MYSQL_USER || 'smanga'
const password = process.env.MYSQL_PASSWORD || 'ci-generated-password'
const database = process.env.MYSQL_DATABASE || 'smanga'

const conn = await mysql.createConnection({ host, port, user, password, database })

try {
  const [indexRows] = await conn.query(
    "SHOW INDEX FROM `manga` WHERE Key_name = 'idxMangaLatest'"
  )
  const columns = [...indexRows]
    .sort((a, b) => a.Seq_in_index - b.Seq_in_index)
    .map((row) => row.Column_name)
  assert.deepEqual(columns, ['deleteFlag', 'chapterUpdate', 'updateTime', 'mediaId', 'pathId'])
  console.log('[mysql-ci] idxMangaLatest columns:', columns.join(', '))

  await conn.query('SET FOREIGN_KEY_CHECKS = 0')
  for (const table of ['chapter', 'manga', 'path', 'mediaPermisson', 'media', 'user']) {
    await conn.query(`DELETE FROM \`${table}\``)
  }
  await conn.query('SET FOREIGN_KEY_CHECKS = 1')

  const [media1] = await conn.query(
    "INSERT INTO media (mediaName, mediaType, deleteFlag) VALUES ('CI Library 1', 0, 0)"
  )
  const [media2] = await conn.query(
    "INSERT INTO media (mediaName, mediaType, deleteFlag) VALUES ('CI Library 2', 0, 0)"
  )
  const [path1] = await conn.query(
    "INSERT INTO path (mediaId, pathContent, pathType, deleteFlag) VALUES (?, '/tmp/ci-lib-1', 'local', 0)",
    [media1.insertId]
  )
  const [path2] = await conn.query(
    "INSERT INTO path (mediaId, pathContent, pathType, deleteFlag) VALUES (?, '/tmp/ci-lib-2', 'local', 0)",
    [media2.insertId]
  )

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

  await conn.query(
    "INSERT INTO user (userName, passWord, role, mediaPermit) VALUES ('ci-admin', MD5('adminpass'), 'admin', 'all')"
  )
  const [viewer] = await conn.query(
    "INSERT INTO user (userName, passWord, role, mediaPermit) VALUES ('ci-viewer', MD5('viewerpass'), 'user', 'limit')"
  )
  await conn.query('INSERT INTO mediaPermisson (userId, mediaId) VALUES (?, ?)', [
    viewer.insertId,
    media1.insertId,
  ])

  const mediaIds = [media1.insertId, media2.insertId]
  const pathIds = [path1.insertId, path2.insertId]

  const [listExplain] = await conn.query(
    `EXPLAIN SELECT m.\`mangaId\` AS \`mangaId\`
       FROM \`manga\` AS m FORCE INDEX (\`idxMangaLatest\`)
       WHERE m.\`deleteFlag\` = 0
         AND m.\`mediaId\` IN (${mediaIds.join(',')})
         AND m.\`pathId\` IN (${pathIds.join(',')})
       ORDER BY m.\`chapterUpdate\` DESC, m.\`updateTime\` DESC
       LIMIT 30 OFFSET 0`
  )
  console.log('[mysql-ci] list EXPLAIN:', JSON.stringify(listExplain))
  assert.equal(
    String(listExplain[0]?.key || '').toLowerCase(),
    'idxmangalatest',
    'list query should use idxMangaLatest'
  )
  assert.ok(
    !/filesort|temporary/i.test(listExplain[0]?.Extra || ''),
    `unexpected list Extra: ${listExplain[0]?.Extra}`
  )

  const [countExplain] = await conn.query(
    `EXPLAIN SELECT COUNT(*) AS \`total\`
       FROM \`manga\` AS m FORCE INDEX (\`idxMangaLatest\`)
       WHERE m.\`deleteFlag\` = 0
         AND m.\`mediaId\` IN (${mediaIds.join(',')})
         AND m.\`pathId\` IN (${pathIds.join(',')})`
  )
  console.log('[mysql-ci] count EXPLAIN:', JSON.stringify(countExplain))
  assert.equal(
    String(countExplain[0]?.key || '').toLowerCase(),
    'idxmangalatest',
    'count query should use idxMangaLatest'
  )
  assert.ok(
    !/filesort|temporary/i.test(countExplain[0]?.Extra || ''),
    `unexpected count Extra: ${countExplain[0]?.Extra}`
  )

  console.log('[mysql-ci] covering index and EXPLAIN checks passed')
} finally {
  await conn.end()
}
