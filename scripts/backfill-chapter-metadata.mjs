#!/usr/bin/env node
/**
 * 修复历史迁移遗留的章节数据：
 * 1. chapter.mediaId 与 manga.mediaId 不一致 → 以 manga 为准修正；
 * 2. zip/cbz/epub 章节 picNum 为 NULL/0 → 统计压缩包内有效图片数并回填。
 *
 * 用法（容器内）：
 *   cd /app/adonis
 *   set -a && . ./.env && set +a
 *   node backfill-chapter-metadata.mjs --dry-run
 *   node backfill-chapter-metadata.mjs
 *   node backfill-chapter-metadata.mjs --include-deleted   # 仅排查历史删除记录时使用
 *
 * 默认只处理 deleteFlag=0 的活章节，避免已删除章节产生大量无意义噪音并拖慢执行。
 * mediaId 修复按目标 mediaId 分组、每批 500 条 updateMany，大幅减少数据库往返。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { PrismaClient } from '@prisma/client'

const require = createRequire(import.meta.url)
const AdmZip = require('adm-zip')

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const includeDeleted = args.has('--include-deleted')
const prisma = new PrismaClient()
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.svg', '.webp'])
const ZIP_EXTENSIONS = new Set(['.zip', '.cbz', '.epub'])
const MEDIA_UPDATE_BATCH_SIZE = 500
const MEDIA_UPDATE_FLUSH_THRESHOLD = 2000

function chunk(values, size) {
  const chunks = []
  for (let i = 0; i < values.length; i += size) chunks.push(values.slice(i, i + size))
  return chunks
}

/**
 * 把 mediaId 修复按目标 mediaId 分组后用 updateMany 批量落库。
 * 3553 条逐条 update 需要 25-30 分钟；按 500 条一批只需个位数到两位数查询。
 */
async function flushMediaFixes(pendingMediaFixes, activeOnly) {
  let batches = 0
  for (const [mediaId, chapterIds] of pendingMediaFixes) {
    for (const batch of chunk(chapterIds, MEDIA_UPDATE_BATCH_SIZE)) {
      await prisma.chapter.updateMany({
        where: {
          chapterId: { in: batch },
          ...(activeOnly ? { deleteFlag: 0 } : {}),
        },
        data: { mediaId },
      })
      batches++
      console.log(`[mediaId] batch ${batch.length} chapters -> mediaId ${mediaId}`)
    }
  }
  pendingMediaFixes.clear()
  return batches
}

function isImageEntry(entryName) {
  const normalized = String(entryName || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '')
  const parts = normalized.split('/')
  const fileName = parts[parts.length - 1] || ''
  if (!IMAGE_EXTENSIONS.has(path.extname(fileName).toLowerCase())) return false
  return !parts.some((part) => part === '__MACOSX' || part.startsWith('.'))
}

function countZipImages(filePath) {
  const zip = new AdmZip(filePath)
  return zip
    .getEntries()
    .filter((entry) => !entry.isDirectory && isImageEntry(entry.entryName || entry.name || '')).length
}

function resolveChapterFile(chapter, pathRecord) {
  const stored = chapter.chapterPath
  if (!stored) return null
  if (
    pathRecord?.storageRootId &&
    pathRecord.storageRoot &&
    pathRecord.storageRoot.enabled === 1 &&
    pathRecord.storageRoot.deleteFlag !== 1
  ) {
    const root = path.resolve(pathRecord.storageRoot.rootPath)
    const target = path.isAbsolute(stored) ? path.resolve(stored) : path.resolve(root, stored)
    const relative = path.relative(root, target)
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      return null
    }
    return target
  }
  return path.isAbsolute(stored) ? stored : path.resolve(stored)
}

async function main() {
  const paths = await prisma.path.findMany({ include: { storageRoot: true } })
  const pathMap = new Map(paths.map((item) => [item.pathId, item]))

  let cursor = 0
  let scanned = 0
  let mediaFixed = 0
  let mediaBatches = 0
  let picNumFixed = 0
  let failed = 0
  const pendingMediaFixes = new Map()
  let pendingMediaCount = 0
  const deletedSkipped = includeDeleted
    ? 0
    : await prisma.chapter.count({ where: { deleteFlag: { not: 0 } } })

  while (true) {
    const rows = await prisma.chapter.findMany({
      where: {
        chapterId: { gt: cursor },
        // 默认只扫描活章节；--include-deleted 时才包含历史已删章节。
        ...(includeDeleted ? {} : { deleteFlag: 0 }),
      },
      orderBy: { chapterId: 'asc' },
      take: 500,
      select: {
        chapterId: true,
        mangaId: true,
        mediaId: true,
        pathId: true,
        chapterPath: true,
        chapterType: true,
        picNum: true,
        deleteFlag: true,
        manga: { select: { mediaId: true, mangaName: true } },
      },
    })
    if (!rows.length) break

    for (const row of rows) {
      cursor = row.chapterId
      scanned++

      if (row.manga && row.mediaId !== row.manga.mediaId) {
        console.log(`[mediaId] chapter ${row.chapterId}: ${row.mediaId} -> ${row.manga.mediaId}`)
        mediaFixed++
        if (!dryRun) {
          const targetMediaId = row.manga.mediaId
          const bucket = pendingMediaFixes.get(targetMediaId) || []
          bucket.push(row.chapterId)
          pendingMediaFixes.set(targetMediaId, bucket)
          pendingMediaCount++
          if (pendingMediaCount >= MEDIA_UPDATE_FLUSH_THRESHOLD) {
            mediaBatches += await flushMediaFixes(pendingMediaFixes, !includeDeleted)
            pendingMediaCount = 0
          }
        }
      }

      const isMissingPicNum = row.picNum == null || row.picNum === 0
      const ext = path.extname(row.chapterPath || '').toLowerCase()
      if (!isMissingPicNum || row.chapterType !== 'zip' || !ZIP_EXTENSIONS.has(ext)) continue

      const filePath = resolveChapterFile(row, pathMap.get(row.pathId))
      if (!filePath || !fs.existsSync(filePath)) {
        console.warn(`[picNum] skip chapter ${row.chapterId}: file missing (${filePath || row.chapterPath})`)
        failed++
        continue
      }

      try {
        const count = countZipImages(filePath)
        console.log(`[picNum] chapter ${row.chapterId} (${row.manga?.mangaName || row.mangaId}): ${count}`)
        if (!dryRun && count > 0) {
          await prisma.chapter.update({
            where: { chapterId: row.chapterId },
            data: { picNum: count },
          })
        }
        if (count > 0) picNumFixed++
      } catch (error) {
        console.warn(`[picNum] failed chapter ${row.chapterId}: ${error?.message || error}`)
        failed++
      }
    }
  }

  if (!dryRun && pendingMediaCount > 0) {
    mediaBatches += await flushMediaFixes(pendingMediaFixes, !includeDeleted)
    pendingMediaCount = 0
  }

  console.log(
    `done scanned=${scanned} mediaFixed=${mediaFixed} mediaBatches=${mediaBatches} picNumFixed=${picNumFixed} failed=${failed} deletedSkipped=${deletedSkipped}` +
      `${dryRun ? ' (dry-run)' : ''}${includeDeleted ? ' (include-deleted)' : ' (active-only)'}`
  )
  if (failed > 0) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
