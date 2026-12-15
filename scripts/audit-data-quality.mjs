#!/usr/bin/env node
/**
 * Smanga 数据质量审计（只读），可选修复 chapterNumber 为 NULL/0 的章节。
 *
 * 用法（容器内）：
 *   cd /app/adonis
 *   set -a && . ./.env && set +a
 *   node audit-data-quality.mjs
 *   node audit-data-quality.mjs --fix-chapter-numbers --dry-run  # 预览修复
 *   node audit-data-quality.mjs --fix-chapter-numbers            # 实际修复
 *
 * 说明：
 * - 默认只统计 deleteFlag=0 的活跃漫画/章节；--include-deleted 会包含已删除记录。
 * - 元数据(tag/describe/author)与漫画卷号覆盖率仅审计，不接入外部元数据源。
 * - 章节名中的 ???? / 替换字符会列出样例；GBK 乱码与损坏路径无法凭空还原，不自动改写。
 * - chapterNumber 修复规则：先按章节名提取（忽略日期/年份），解析不到或与已有编号冲突时，
 *   按 chapterId 顺序使用下一个未占用编号（五位补零），重复执行幂等。
 */
import { PrismaClient } from '@prisma/client'
import { extract_chapter_number } from './app/utils/chapter_number.js'

const args = new Set(process.argv.slice(2))
const includeDeleted = args.has('--include-deleted')
const fixRequested = args.has('--fix-chapter-numbers')
const dryRun = args.has('--dry-run')
const applyFixes = fixRequested && !dryRun
const prisma = new PrismaClient()

const PAGE_SIZE = 2000
const ZERO_NUMBER_RE = /^0+(?:\.0+)?$/

function isInvalidChapterNumber(value) {
  const text = String(value ?? '').trim()
  return !text || ZERO_NUMBER_RE.test(text)
}

function padNumber(value) {
  return String(value).padStart(5, '0')
}

function nextAvailableNumber(used, start = 1) {
  let n = Math.max(1, start)
  while (used.has(padNumber(n))) n++
  return padNumber(n)
}

function chunk(items, size) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

async function scanData() {
  const mangaWhere = includeDeleted ? {} : { deleteFlag: 0 }
  const chapterWhere = includeDeleted ? {} : { deleteFlag: 0 }

  const [
    mangaTotal,
    noTag,
    noDescribe,
    noAuthor,
    noCover,
    mangaNumberEmpty,
    mangasWithQuestionName,
    chapterTotal,
  ] = await Promise.all([
    prisma.manga.count({ where: mangaWhere }),
    prisma.manga.count({ where: { ...mangaWhere, mangaTags: { none: {} } } }),
    prisma.manga.count({
      where: { ...mangaWhere, OR: [{ describe: null }, { describe: '' }] },
    }),
    prisma.manga.count({
      where: { ...mangaWhere, OR: [{ author: null }, { author: '' }] },
    }),
    prisma.manga.count({
      where: { ...mangaWhere, OR: [{ mangaCover: null }, { mangaCover: '' }] },
    }),
    prisma.manga.count({
      where: { ...mangaWhere, OR: [{ mangaNumber: null }, { mangaNumber: '' }] },
    }),
    prisma.manga.count({
      where: {
        ...mangaWhere,
        OR: [{ mangaName: { contains: '??' } }, { mangaName: { contains: '\uFFFD' } }],
      },
    }),
    prisma.chapter.count({ where: chapterWhere }),
  ])

  let cursor = 0
  let invalidChapterNumber = 0
  let questionMarkChapters = 0
  let picNumMissing = 0
  const picNumByType = new Map()
  const duplicateCounts = new Map()
  const invalidRows = []
  const garbledSamples = []

  while (true) {
    const rows = await prisma.chapter.findMany({
      where: { ...chapterWhere, chapterId: { gt: cursor } },
      orderBy: { chapterId: 'asc' },
      take: PAGE_SIZE,
      select: {
        chapterId: true,
        mangaId: true,
        chapterName: true,
        chapterNumber: true,
        chapterType: true,
        picNum: true,
      },
    })
    if (!rows.length) break

    for (const row of rows) {
      cursor = row.chapterId
      if (isInvalidChapterNumber(row.chapterNumber)) {
        invalidChapterNumber++
        invalidRows.push(row)
      } else {
        const key = `${row.mangaId}\u0000${String(row.chapterNumber).trim()}`
        duplicateCounts.set(key, (duplicateCounts.get(key) || 0) + 1)
      }

      if (/\?\?|\uFFFD/.test(row.chapterName || '')) {
        questionMarkChapters++
        if (garbledSamples.length < 8) {
          garbledSamples.push({
            chapterId: row.chapterId,
            chapterName: row.chapterName,
            chapterNumber: row.chapterNumber,
          })
        }
      }

      if (row.picNum == null || row.picNum === 0) {
        picNumMissing++
        const type = row.chapterType || 'unknown'
        picNumByType.set(type, (picNumByType.get(type) || 0) + 1)
      }
    }
  }

  let duplicateGroups = 0
  let duplicateChapters = 0
  for (const count of duplicateCounts.values()) {
    if (count > 1) {
      duplicateGroups++
      duplicateChapters += count
    }
  }

  return {
    scope: includeDeleted ? 'all (including deleted)' : 'active (deleteFlag=0)',
    mangaTotal,
    chapterTotal,
    metadata: {
      noTag,
      noDescribe,
      noAuthor,
      noCover,
      mangaNumberEmpty,
      mangasWithQuestionName,
    },
    chapterNumber: {
      invalid: invalidChapterNumber,
      duplicateGroups,
      duplicateChapters,
    },
    names: {
      questionMarkChapters,
      garbledSamples,
    },
    picNum: {
      missing: picNumMissing,
      byType: Object.fromEntries([...picNumByType.entries()].sort()),
    },
    invalidRows,
  }
}

async function repairChapterNumbers(invalidRows) {
  if (!invalidRows.length) {
    console.log('[data-quality] chapterNumber 无需修复。')
    return
  }

  const byManga = new Map()
  for (const row of invalidRows) {
    if (!byManga.has(row.mangaId)) byManga.set(row.mangaId, [])
    byManga.get(row.mangaId).push(row)
  }

  const fixes = []
  const chapterWhere = includeDeleted ? {} : { deleteFlag: 0 }

  for (const mangaId of [...byManga.keys()].sort((a, b) => a - b)) {
    const rows = await prisma.chapter.findMany({
      where: { ...chapterWhere, mangaId },
      orderBy: { chapterId: 'asc' },
      select: { chapterId: true, chapterName: true, chapterNumber: true },
    })

    const validUsed = new Set()
    for (const row of rows) {
      if (!isInvalidChapterNumber(row.chapterNumber)) {
        validUsed.add(String(row.chapterNumber).trim())
      }
    }

    const used = new Set(validUsed)
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]
      if (!isInvalidChapterNumber(row.chapterNumber)) continue

      let next = extract_chapter_number(row.chapterName, 5)
      if (!next || ZERO_NUMBER_RE.test(next) || used.has(next)) {
        next = nextAvailableNumber(used, index + 1)
      }
      used.add(next)
      fixes.push({
        chapterId: row.chapterId,
        mangaId,
        oldValue: row.chapterNumber,
        newValue: next,
        chapterName: row.chapterName,
      })
    }
  }

  const sample = fixes.slice(0, 12)
  for (const item of sample) {
    console.log(
      `[chapterNumber] chapter ${item.chapterId} (manga ${item.mangaId}): ${JSON.stringify(item.oldValue)} -> ${item.newValue}`
    )
  }
  if (fixes.length > sample.length) {
    console.log(`[chapterNumber] ... 其余 ${fixes.length - sample.length} 条省略`)
  }

  if (!applyFixes) {
    console.log(
      `[chapterNumber] 预览 ${fixes.length} 条待修复；加 --fix-chapter-numbers（去掉 --dry-run）后写入。`
    )
    return
  }

  const UPDATE_CHUNK = 100
  for (const batch of chunk(fixes, UPDATE_CHUNK)) {
    await prisma.$transaction(
      batch.map((item) =>
        prisma.chapter.update({
          where: { chapterId: item.chapterId },
          data: { chapterNumber: item.newValue },
        })
      ),
      { timeout: 60_000 }
    )
  }
  console.log(`[chapterNumber] 已批量修复 ${fixes.length} 条章节号。`)
}

async function main() {
  const report = await scanData()
  console.log(`[data-quality] scope=${report.scope} manga=${report.mangaTotal} chapter=${report.chapterTotal}`)
  console.log(
    `[data-quality] metadata: noTag=${report.metadata.noTag} noDescribe=${report.metadata.noDescribe} noAuthor=${report.metadata.noAuthor} noCover=${report.metadata.noCover} mangaNumberEmpty=${report.metadata.mangaNumberEmpty}`
  )
  console.log(
    `[data-quality] chapterNumber: invalid=${report.chapterNumber.invalid} duplicateGroups=${report.chapterNumber.duplicateGroups} duplicateChapters=${report.chapterNumber.duplicateChapters}`
  )
  console.log(
    `[data-quality] names: chapterWithQuestionMark=${report.names.questionMarkChapters} mangaWithQuestionMark=${report.metadata.mangasWithQuestionName}`
  )
  console.log(
    `[data-quality] picNum: missing=${report.picNum.missing} byType=${JSON.stringify(report.picNum.byType)}`
  )
  if (report.names.garbledSamples.length) {
    console.log('[data-quality] questionMark samples:')
    for (const item of report.names.garbledSamples) {
      console.log(`  chapter ${item.chapterId}: ${JSON.stringify(item.chapterName)}`)
    }
  }

  if (fixRequested) {
    await repairChapterNumbers(report.invalidRows)
  } else if (report.chapterNumber.invalid > 0) {
    console.log(
      '[data-quality] 可用 --fix-chapter-numbers --dry-run 预览 chapterNumber 修复；确认后再加 --fix-chapter-numbers 执行。'
    )
  }
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
