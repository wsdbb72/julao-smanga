#!/usr/bin/env node
/**
 * 从漫画标题/目录名回填 mangaNumber 卷号（Issue #15）。
 *
 * 用法（容器内）：
 *   cd /app/adonis
 *   set -a && . ./.env && set +a
 *   node backfill-manga-number.mjs                 # 默认 dry-run，只预览不写入
 *   node backfill-manga-number.mjs --apply         # 实际写入空 mangaNumber
 *   node backfill-manga-number.mjs --overwrite --apply  # 连同非空值一起重新解析
 *
 * 说明：
 * - 复用 app/utils/manga_number.js，与扫描任务使用同一解析规则：
 *   仅识别 Vol.xx / Volume xx / 第X卷 / XX卷 / 卷XX / 中文数字卷号；
 *   解析失败保持空，不把年份、话数等数字当卷号。
 * - 默认只处理 deleteFlag=0 且 mangaNumber 为 NULL/空 的漫画，重复执行幂等。
 * - 先解析完再按解析结果分组批量 updateMany（500 条/批），避免逐条写库。
 */
import { PrismaClient } from '@prisma/client'
import { extract_manga_number } from './app/utils/manga_number.js'

const args = process.argv.slice(2)
const argSet = new Set(args)
const apply = argSet.has('--apply')
const overwrite = argSet.has('--overwrite')
const includeDeleted = argSet.has('--include-deleted')

const limitArg = args.find((item) => item.startsWith('--limit='))
const widthArg = args.find((item) => item.startsWith('--width='))
const limit = limitArg ? Math.max(0, Number.parseInt(limitArg.slice('--limit='.length), 10) || 0) : 0
const width = widthArg
  ? Math.max(1, Number.parseInt(widthArg.slice('--width='.length), 10) || 3)
  : 3

const PAGE_SIZE = 2000
const UPDATE_BATCH_SIZE = 500
const SAMPLE_LIMIT = 20
const prisma = new PrismaClient()

function chunk(values, size) {
  const out = []
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size))
  return out
}

function isBlank(value) {
  return value === null || value === undefined || value === ''
}

async function main() {
  let cursor = 0
  let scanned = 0
  let skippedNonEmpty = 0
  let parsed = 0
  let emptyResult = 0
  let unchanged = 0
  let planned = 0
  let updated = 0
  let batches = 0
  let samples = 0
  let reachedLimit = false
  const pendingByValue = new Map()

  while (!reachedLimit) {
    const rows = await prisma.manga.findMany({
      where: {
        ...(includeDeleted ? {} : { deleteFlag: 0 }),
        mangaId: { gt: cursor },
      },
      orderBy: { mangaId: 'asc' },
      take: PAGE_SIZE,
      select: { mangaId: true, mangaName: true, title: true, mangaNumber: true },
    })
    if (!rows.length) break
    cursor = rows[rows.length - 1].mangaId

    for (const row of rows) {
      scanned++
      if (!overwrite && !isBlank(row.mangaNumber)) {
        skippedNonEmpty++
        continue
      }

      const next =
        extract_manga_number(row.mangaName, width) ?? extract_manga_number(row.title, width)
      if (!next) {
        emptyResult++
        continue
      }
      parsed++
      if (String(row.mangaNumber ?? '') === next) {
        unchanged++
        continue
      }

      planned++
      if (!pendingByValue.has(next)) pendingByValue.set(next, [])
      pendingByValue.get(next).push(row.mangaId)
      if (samples < SAMPLE_LIMIT) {
        samples++
        console.log(
          `[manga-number] #${row.mangaId} ${JSON.stringify(row.mangaName || row.title || '')} -> ${next}` +
            ` (was ${JSON.stringify(row.mangaNumber ?? '')})`
        )
      }
      if (limit > 0 && planned >= limit) {
        reachedLimit = true
        break
      }
    }
  }

  console.log(
    `[manga-number] scanned=${scanned} skippedNonEmpty=${skippedNonEmpty} parsed=${parsed}` +
      ` unchanged=${unchanged} noVolume=${emptyResult} planned=${planned}`
  )

  if (!apply) {
    console.log(
      `[manga-number] dry-run：未写入数据库。添加 --apply 执行${overwrite ? '（会覆盖非空值）' : ''}。`
    )
    return
  }

  for (const [value, ids] of pendingByValue) {
    for (const batch of chunk(ids, UPDATE_BATCH_SIZE)) {
      const result = await prisma.manga.updateMany({
        where: {
          mangaId: { in: batch },
          ...(includeDeleted ? {} : { deleteFlag: 0 }),
          ...(overwrite ? {} : { OR: [{ mangaNumber: null }, { mangaNumber: '' }] }),
        },
        data: { mangaNumber: value },
      })
      updated += result.count
      batches++
    }
  }

  console.log(`[manga-number] updated=${updated} batches=${batches}`)
}

try {
  await main()
} finally {
  await prisma.$disconnect().catch(() => {})
}
