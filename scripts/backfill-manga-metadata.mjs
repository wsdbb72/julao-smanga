#!/usr/bin/env node
/**
 * 离线回填漫画元数据（Issue #14：tag / describe / author）。
 *
 * 数据源：Bangumi（默认仅搜 type=1 且 tag=漫画）与 AniList（GraphQL）。
 * 默认只做 dry-run：按标题查询、计算置信度，只展示达到阈值的候选，不写数据库。
 * 确认候选后可显式 --apply，或 --report=file 导出后人工删改，再 --from-report=file 写入。
 *
 * 安全策略：
 * - 只处理 deleteFlag=0 的活漫画（除非 --include-deleted）；
 * - 默认只补缺失字段，不覆盖已有 author/describe/tags；--overwrite 才覆盖标量；
 * - 标题归一化后做严格匹配（阈值默认 0.92），不做模糊猜测；
 * - 过滤标题/作者同名 tag、年份与常见 meta tag，避免把无意义标签写进库；
 * - 逐源限速，网络失败只跳过当前漫画，不中断整批。
 *
 * 用法（容器内）：
 *   cd /app/adonis
 *   set -a && . ./.env && set +a
 *   node backfill-manga-metadata.mjs --limit=20 --report=/data/cache/metadata-review.json
 *   node backfill-manga-metadata.mjs --from-report=/data/cache/metadata-review.json --apply
 *   node backfill-manga-metadata.mjs --source=bangumi --only=author,describe --apply --limit=50
 *   node backfill-manga-metadata.mjs --self-test
 */
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export const BANGUMI_SEARCH_URL = 'https://api.bgm.tv/v0/search/subjects'
export const ANILIST_GRAPHQL_URL = 'https://graphql.anilist.co'
export const USER_AGENT =
  'julao-smanga-metadata-backfill/1.0 (https://github.com/wsdbb72/julao-smanga)'
export const FIELD_NAMES = ['tag', 'describe', 'author']
export const SOURCE_NAMES = ['bangumi', 'anilist']

const DEFAULT_MIN_SCORE = 0.92
const DEFAULT_MAX_TAGS = 8
const DEFAULT_MAX_DESCRIPTION = 2000
const DEFAULT_BANGUMI_DELAY_MS = 1100
const DEFAULT_ANILIST_DELAY_MS = 750
const DEFAULT_TIMEOUT_MS = 15000
const PAGE_SIZE = 500
const MAX_REMOTE_TITLE_LENGTH = 240

const BLOCKED_TAG_NAMES = new Set(
  [
    '漫画', '漫畫', '日本', '日漫', '日本漫画', '日本漫畫', '漫画系列', '漫畫系列',
    '已完结', '連載中', '连载中', '已完結', '连载', '連載', '系列', '原创', '原創',
    '单行本', '單行本', '一般向', '全年齡', '全年龄', '限制级', '限制級', 'r18',
    'マンガ', 'コミック', 'manga', 'comic', 'comics', 'japanese', 'ongoing', 'completed',
    'finished', 'series', 'original', 'webcomic',
  ].map((item) => item.normalize('NFKC').toLowerCase())
)

const BLOCKED_TAG_RE =
  /^(?:19|20)\d{2}$|出版社|文庫|文库|周刊|週刊|月刊|少年jump|weekly|magazine|コミック|出版社$/

const AUTHOR_INFOBOX_KEYS = new Set([
  '作者', '原作', '作画', '作畫', '画师', '畫師', '插图', '插畫', 'author', 'creator',
])

/** 标题归一化：全角转半角、去卷号/标点/括注符号，便于严格比较。 */
export function normalize_title(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\bvol(?:ume)?\.?\s*\d+(?:\.\d+)?\b/g, ' ')
    .replace(/第\s*\d+(?:\.\d+)?\s*[卷巻话話]/g, ' ')
    .replace(/\d+(?:\.\d+)?\s*[卷巻]/g, ' ')
    .replace(/[卷巻]\s*\d+(?:\.\d+)?/g, ' ')
    .replace(/第\s*[零〇一二两三四五六七八九十百千]+\s*[卷巻话話]/g, ' ')
    .replace(/[零〇一二两三四五六七八九十百千]+\s*[卷巻]/g, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[\[\]【】()（）{}「」『』《》〈〉<>]/g, ' ')
    .replace(/[：:·・\-–—_~～/\\|,，.。!！?？'"“”‘’`@#%&+*=^]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function levenshtein_distance(a, b) {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
    }
    prev = curr
  }
  return prev[b.length]
}

/** 0..1 标题相似度；仅对完全相同/包含/单字编辑误差给出高分。 */
export function title_similarity(a, b) {
  const na = normalize_title(a)
  const nb = normalize_title(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length <= nb.length ? nb : na
  if (shorter.length >= 3 && longer.includes(shorter)) {
    const ratio = shorter.length / longer.length
    if (ratio >= 0.5) return Math.min(0.99, 0.75 + 0.25 * ratio)
  }
  const maxLen = Math.max(na.length, nb.length)
  if (maxLen >= 4) {
    const similarity = 1 - levenshtein_distance(na, nb) / maxLen
    if (similarity >= 0.8) return similarity
  }
  return 0
}

export function best_title_score(localTitles, remoteTitles) {
  let best = 0
  for (const local of localTitles) {
    for (const remote of remoteTitles) {
      best = Math.max(best, title_similarity(local, remote))
    }
  }
  return Math.round(best * 10000) / 10000
}

export function clean_text(value, maxLength = DEFAULT_MAX_DESCRIPTION) {
  let text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/~!|!~/g, '')
    .replace(/[\u3000]+/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (maxLength > 0 && text.length > maxLength) {
    text = text.slice(0, Math.max(0, maxLength - 1)).replace(/\s+$/, '') + '…'
  }
  return text
}

function clean_author_parts(values) {
  const parts = []
  const seen = new Set()
  for (const value of values) {
    const cleaned = String(value ?? '')
      .replace(/\s+/g, ' ')
      .replace(/^[\s/、,，;；]+|[\s/、,，;；]+$/g, '')
      .trim()
    if (!cleaned || cleaned.length > 100) continue
    const key = cleaned.normalize('NFKC').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    parts.push(cleaned)
    if (parts.length >= 3) break
  }
  return parts.join(' / ').slice(0, 160)
}

function infobox_values(infobox, keys) {
  if (!Array.isArray(infobox)) return []
  const values = []
  for (const item of infobox) {
    if (!item || typeof item !== 'object') continue
    const key = String(item.key ?? '').trim().toLowerCase()
    if (!keys.has(key)) continue
    if (typeof item.value === 'string') values.push(item.value)
    else if (Array.isArray(item.value)) {
      for (const entry of item.value) {
        if (typeof entry === 'string') values.push(entry)
        else if (entry && typeof entry === 'object' && typeof entry.v === 'string') {
          if (!entry.k) values.push(entry.v)
        }
      }
    }
  }
  return values
}

export function extract_bangumi_author(item) {
  return clean_author_parts(infobox_values(item?.infobox, AUTHOR_INFOBOX_KEYS))
}

export function parse_anilist_staff(staff) {
  const edges = staff?.edges
  if (!Array.isArray(edges)) return ''
  const selected = []
  for (const edge of edges) {
    const role = String(edge?.role ?? '')
    if (!role || /assistant/i.test(role)) continue
    if (!/(story|art|original|creator|author)/i.test(role)) continue
    const full = edge?.node?.name?.full
    if (full) selected.push(full)
  }
  return clean_author_parts(selected)
}

function candidate_title_keys(titles, author) {
  const keys = new Set()
  for (const title of titles) {
    const normalized = normalize_title(title)
    if (normalized) keys.add(normalized)
  }
  if (author) {
    for (const part of String(author).split('/')) {
      const normalized = normalize_title(part)
      if (normalized) keys.add(normalized)
    }
  }
  return keys
}

/** 过滤标题/作者同名 tag、年份与常见 meta/publisher tag，并去重限量。 */
export function filter_remote_tags(tags, { titles = [], author = '', maxTags = DEFAULT_MAX_TAGS } = {}) {
  const blocked = candidate_title_keys(titles, author)
  const seen = new Set()
  const result = []
  for (const raw of tags) {
    const name = String(raw ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!name || name.length > 40 || /^https?:\/\//i.test(name)) continue
    const normalized = name.normalize('NFKC').toLowerCase()
    if (seen.has(normalized)) continue
    if (BLOCKED_TAG_NAMES.has(normalized)) continue
    if (BLOCKED_TAG_RE.test(normalized)) continue
    if (blocked.has(normalize_title(name))) continue
    seen.add(normalized)
    result.push(name)
    if (result.length >= maxTags) break
  }
  return result
}

export function parse_bangumi_item(
  item,
  { maxTags = DEFAULT_MAX_TAGS, maxDescription = DEFAULT_MAX_DESCRIPTION } = {}
) {
  if (!item || typeof item !== 'object') return null
  const titles = [item.name, item.name_cn].filter((value) => typeof value === 'string' && value.trim())
  if (!titles.length) return null
  const author = extract_bangumi_author(item)
  const rawTags = (Array.isArray(item.tags) ? item.tags : [])
    .slice()
    .sort((a, b) => Number(b?.count ?? 0) - Number(a?.count ?? 0))
    .map((tag) => tag?.name)
  return {
    source: 'bangumi',
    sourceId: item.id ?? null,
    titles: titles.slice(0, 5),
    platform: item.platform || '',
    author,
    describe: clean_text(item.summary, maxDescription),
    tags: filter_remote_tags(rawTags, { titles, author, maxTags }),
  }
}

export function parse_anilist_media(
  item,
  { maxTags = DEFAULT_MAX_TAGS, maxDescription = DEFAULT_MAX_DESCRIPTION } = {}
) {
  if (!item || typeof item !== 'object') return null
  const title = item.title || {}
  const titles = [title.romaji, title.english, title.native].filter(
    (value) => typeof value === 'string' && value.trim()
  )
  if (!titles.length) return null
  const author = parse_anilist_staff(item.staff)
  const rawTags = [
    ...(Array.isArray(item.genres) ? item.genres : []),
    ...(Array.isArray(item.tags) ? item.tags : [])
      .filter((tag) => !tag?.isGeneralSpoiler && !tag?.isMediaSpoiler)
      .slice()
      .sort((a, b) => Number(b?.rank ?? 0) - Number(a?.rank ?? 0))
      .map((tag) => tag?.name),
  ]
  return {
    source: 'anilist',
    sourceId: item.id ?? null,
    titles: titles.slice(0, 5),
    platform: 'MANGA',
    author,
    describe: clean_text(item.description, maxDescription),
    tags: filter_remote_tags(rawTags, { titles, author, maxTags }),
  }
}

export function is_blank(value) {
  return value === null || value === undefined || String(value).trim() === ''
}

/**
 * 只生成允许写入的字段；默认仅补空字段，不改已有 author/describe/tags。
 * tags 是“在现有标签基础上补充”，不会删除用户已有标签。
 */
export function build_updates(
  row,
  match,
  {
    fields = FIELD_NAMES,
    overwrite = false,
    maxTags = DEFAULT_MAX_TAGS,
    maxDescription = DEFAULT_MAX_DESCRIPTION,
  } = {}
) {
  const selected = new Set(fields)
  const updates = {}
  if (selected.has('author') && match.author && (overwrite || is_blank(row.author))) {
    updates.author = match.author
  }
  if (selected.has('describe') && match.describe && (overwrite || is_blank(row.describe))) {
    updates.describe = clean_text(match.describe, maxDescription)
  }
  const existingTags = Array.isArray(row.mangaTags) ? row.mangaTags : []
  if (selected.has('tag') && match.tags?.length && (overwrite || existingTags.length === 0)) {
    const existingNames = new Set(
      existingTags.map((mt) => String(mt?.tag?.tagName ?? mt?.tagName ?? '').normalize('NFKC').toLowerCase())
    )
    const tags = match.tags.filter(
      (tag) => overwrite || !existingNames.has(tag.normalize('NFKC').toLowerCase())
    )
    if (tags.length) updates.tags = tags.slice(0, maxTags)
  }
  return updates
}

export function normalize_remote_error(error) {
  return error instanceof Error ? error.message : String(error)
}

async function post_json(url, body, { timeoutMs = DEFAULT_TIMEOUT_MS, headers = {} } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!response.ok) {
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get('retry-after') || '')
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 1200
        await new Promise((resolve) => setTimeout(resolve, waitMs))
        const retry = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
            ...headers,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        if (retry.ok) return retry.json()
        throw new Error(`HTTP ${retry.status}`)
      }
      throw new Error(`HTTP ${response.status}`)
    }
    return response.json()
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`timeout after ${timeoutMs}ms`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

class SourceThrottle {
  constructor(delayMs, sources) {
    this.delayMs = delayMs
    this.lastAt = new Map(sources.map((source) => [source, 0]))
  }

  async wait(source) {
    const effectiveDelay =
      this.delayMs ?? (source === 'bangumi' ? DEFAULT_BANGUMI_DELAY_MS : DEFAULT_ANILIST_DELAY_MS)
    const last = this.lastAt.get(source) ?? 0
    const waitMs = last + effectiveDelay - Date.now()
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    this.lastAt.set(source, Date.now())
  }
}

async function search_bangumi(keyword, opts) {
  const payload = await post_json(
    BANGUMI_SEARCH_URL,
    { keyword, filter: { type: [1], tag: ['漫画'] } },
    { timeoutMs: opts.timeoutMs }
  )
  const items = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.list) ? payload.list : []
  return items
    .filter(
      (item) =>
        !item?.platform || /漫画|漫畫|マンガ|コミック|manga|comic/i.test(String(item.platform))
    )
    .map((item) =>
      parse_bangumi_item(item, {
        maxTags: opts.maxTags,
        maxDescription: opts.maxDescription,
      })
    )
    .filter(Boolean)
}

async function search_anilist(keyword, opts) {
  const query = `query ($search: String) {
    Page(page: 1, perPage: 5) {
      media(search: $search, type: MANGA) {
        id
        title { romaji english native }
        description(asHtml: false)
        genres
        tags { name rank isGeneralSpoiler isMediaSpoiler }
        staff(perPage: 10) { edges { role node { name { full } } } }
      }
    }
  }`
  const payload = await post_json(
    ANILIST_GRAPHQL_URL,
    { query, variables: { search: keyword } },
    { timeoutMs: opts.timeoutMs }
  )
  const items = Array.isArray(payload?.data?.Page?.media) ? payload.data.Page.media : []
  return items
    .map((item) =>
      parse_anilist_media(item, {
        maxTags: opts.maxTags,
        maxDescription: opts.maxDescription,
      })
    )
    .filter(Boolean)
}

const SOURCE_SEARCHERS = { bangumi: search_bangumi, anilist: search_anilist }
const SOURCE_PRIORITY = { bangumi: 0, anilist: 1 }

function unique_nonempty(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    const text = String(value ?? '').trim()
    if (!text || text.length > MAX_REMOTE_TITLE_LENGTH) continue
    const key = text.normalize('NFKC').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
  }
  return out
}

async function find_match(localTitles, opts, throttle) {
  const titles = unique_nonempty(localTitles)
  for (const query of titles) {
    const candidates = []
    for (const source of opts.sources) {
      try {
        await throttle.wait(source)
        const items = await SOURCE_SEARCHERS[source](query, opts)
        for (const item of items) {
          const score = best_title_score(titles, item.titles)
          if (score >= opts.minScore) candidates.push({ ...item, score, query })
        }
      } catch (error) {
        opts.errors++
        console.warn(`[metadata] source=${source} query=${JSON.stringify(query)} failed: ${normalize_remote_error(error)}`)
      }
    }
    if (!candidates.length) continue
    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        (SOURCE_PRIORITY[a.source] ?? 9) - (SOURCE_PRIORITY[b.source] ?? 9)
    )
    return candidates[0]
  }
  return null
}

function parse_cli(argv) {
  const flags = new Set()
  const values = new Map()
  for (const arg of argv) {
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`)
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
    if (eq === -1) flags.add(key)
    else values.set(key, arg.slice(eq + 1))
  }
  const sourcesArg = (values.get('source') || 'all').toLowerCase()
  const sources =
    sourcesArg === 'all'
      ? [...SOURCE_NAMES]
      : sourcesArg.split(',').map((item) => item.trim()).filter(Boolean)
  if (!sources.length || sources.some((source) => !SOURCE_NAMES.includes(source))) {
    throw new Error(`--source 只支持 bangumi / anilist / all，收到: ${sourcesArg}`)
  }
  const fields = (values.get('only') || FIELD_NAMES.join(','))
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (!fields.length || fields.some((field) => !FIELD_NAMES.includes(field))) {
    throw new Error(`--only 只支持 tag,describe,author，收到: ${values.get('only')}`)
  }
  const number_value = (key, fallback, { min = 0 } = {}) => {
    if (!values.has(key)) return fallback
    const parsed = Number(values.get(key))
    if (!Number.isFinite(parsed) || parsed < min) {
      throw new Error(`--${key} 必须是不小于 ${min} 的数字`)
    }
    return parsed
  }
  if (number_value('min-score', DEFAULT_MIN_SCORE, { min: 0 }) > 1) {
    throw new Error('--min-score 必须在 0..1 之间')
  }
  return {
    help: flags.has('help') || flags.has('h'),
    selfTest: flags.has('self-test'),
    errors: 0,
    apply: flags.has('apply'),
    overwrite: flags.has('overwrite'),
    includeDeleted: flags.has('include-deleted'),
    dryRun: flags.has('dry-run'),
    sources,
    fields,
    minScore: number_value('min-score', DEFAULT_MIN_SCORE, { min: 0 }),
    maxTags: Math.floor(number_value('max-tags', DEFAULT_MAX_TAGS, { min: 1 })),
    maxDescription: Math.floor(number_value('max-description', DEFAULT_MAX_DESCRIPTION, { min: 100 })),
    timeoutMs: number_value('timeout-ms', DEFAULT_TIMEOUT_MS, { min: 100 }),
    delayMs: values.has('delay-ms') ? number_value('delay-ms', 0, { min: 0 }) : null,
    limit: Math.floor(number_value('limit', 0, { min: 0 })),
    mediaId: values.has('media-id') ? Math.floor(number_value('media-id', 0, { min: 1 })) : null,
    mangaId: values.has('manga-id') ? Math.floor(number_value('manga-id', 0, { min: 1 })) : null,
    report: values.get('report') || '',
    fromReport: values.get('from-report') || '',
  }
}

function print_help() {
  console.log(`用法: node backfill-manga-metadata.mjs [options]

  --source=bangumi|anilist|all  数据源，默认 all（Bangumi 优先）
  --only=tag,describe,author    仅处理指定字段，默认全部
  --min-score=0.92              标题匹配最低置信度（0..1）
  --max-tags=8                  每条漫画最多补入的标签数
  --max-description=2000        简介最长字符数
  --limit=N                     最多检查 N 条缺失漫画（0=不限）
  --media-id=N                  只处理指定媒体库
  --manga-id=N                  只处理指定漫画
  --include-deleted             包含已删除漫画
  --overwrite                   覆盖已有 author/describe，并补充已有标签列表
  --report=PATH                 dry-run / apply 时把候选写入 JSON，便于人工复核
  --from-report=PATH            从人工确认过的 JSON 直接写入（不访问外网）
  --apply                       实际写库；不带该参数只 dry-run
  --delay-ms=N                  覆盖每个数据源的请求间隔
  --timeout-ms=15000            单次请求超时
  --self-test                   离线自检解析/评分逻辑后退出
`)
}

function assert_self_test(condition, message) {
  if (!condition) throw new Error(`self-test failed: ${message}`)
}

function run_self_test() {
  const bgm = parse_bangumi_item({
    id: 8491,
    name: '進撃の巨人',
    name_cn: '进击的巨人',
    platform: '漫画',
    summary: '\u3000\u3000人类曾一度因被巨人捕食而崩溃。',
    infobox: [
      { key: '中文名', value: '进击的巨人' },
      { key: '作者', value: '諫山創' },
      { key: '出版社', value: '講談社' },
    ],
    tags: [
      { name: '漫画', count: 725 },
      { name: '諫山創', count: 720 },
      { name: '进击的巨人', count: 639 },
      { name: '热血', count: 384 },
      { name: '2010', count: 10 },
      { name: '冒险', count: 145 },
    ],
  })
  assert_self_test(bgm?.author === '諫山創', 'bangumi author')
  assert_self_test(bgm?.describe === '人类曾一度因被巨人捕食而崩溃。', 'bangumi summary')
  assert_self_test(
    JSON.stringify(bgm?.tags) === JSON.stringify(['热血', '冒险']),
    'bangumi tags filter'
  )
  assert_self_test(normalize_title('海贼王 Vol.12 [完全版]') === '海贼王 完全版', 'normalize title')
  assert_self_test(title_similarity('进击的巨人', '进击的巨人') === 1, 'exact score')
  assert_self_test(title_similarity('进击的巨人', '进击的巨人 外传') < 0.92, 'reject sequel')
  assert_self_test(best_title_score(['海贼王 Vol.12'], ['ONE PIECE', '海贼王']) === 1, 'alias score')

  const anilist = parse_anilist_media({
    id: 53390,
    title: { romaji: 'Shingeki no Kyojin', english: 'Attack on Titan', native: '進撃の巨人' },
    description: 'A story.<br><br>(Source: Test) <i>Note</i>',
    genres: ['Action', 'Drama'],
    tags: [
      { name: 'Action', rank: 99 },
      { name: 'Shounen', rank: 90 },
      { name: 'Spoiler', rank: 99, isGeneralSpoiler: true },
    ],
    staff: {
      edges: [
        { role: 'Assistant', node: { name: { full: 'Assistant Person' } } },
        { role: 'Story & Art', node: { name: { full: 'Hajime Isayama' } } },
      ],
    },
  })
  assert_self_test(anilist?.author === 'Hajime Isayama', 'anilist staff')
  assert_self_test(anilist?.describe === 'A story.\n\n(Source: Test) Note', 'anilist description')
  assert_self_test(JSON.stringify(anilist?.tags) === JSON.stringify(['Action', 'Drama', 'Shounen']), 'anilist tags')

  const missing = build_updates(
    { mangaId: 1, mangaName: '进击的巨人', author: null, describe: '', mangaTags: [] },
    bgm,
    { fields: FIELD_NAMES, overwrite: false }
  )
  assert_self_test(missing.author === '諫山創' && missing.describe && missing.tags?.length === 2, 'fill missing')
  const existing = build_updates(
    { mangaId: 1, mangaName: '进击的巨人', author: '保留作者', describe: '保留简介', mangaTags: [{ tag: { tagName: '已有' } }] },
    bgm,
    { fields: FIELD_NAMES, overwrite: false }
  )
  assert_self_test(Object.keys(existing).length === 0, 'do not overwrite')
  const overwritten = build_updates(
    { mangaId: 1, mangaName: '进击的巨人', author: '旧作者', describe: '旧简介', mangaTags: [{ tag: { tagName: '热血' } }] },
    bgm,
    { fields: FIELD_NAMES, overwrite: true }
  )
  assert_self_test(overwritten.author === '諫山創' && overwritten.tags?.includes('冒险'), 'overwrite scalar/merge tags')

  console.log('[metadata] self-test OK (parsers, title scoring, tag filtering, merge policy)')
}

async function load_rows(prisma, opts) {
  const rows = []
  let cursor = 0
  let inspected = 0
  while (true) {
    const needWhere = []
    if (opts.fields.includes('tag')) needWhere.push({ mangaTags: { none: {} } })
    if (opts.fields.includes('describe')) needWhere.push({ OR: [{ describe: null }, { describe: '' }] })
    if (opts.fields.includes('author')) needWhere.push({ OR: [{ author: null }, { author: '' }] })
    const rows_batch = await prisma.manga.findMany({
      where: {
        ...(opts.includeDeleted ? {} : { deleteFlag: 0 }),
        ...(opts.mediaId ? { mediaId: opts.mediaId } : {}),
        ...(opts.overwrite || !needWhere.length ? {} : { OR: needWhere }),
        ...(opts.mangaId ? { mangaId: opts.mangaId } : { mangaId: { gt: cursor } }),
      },
      orderBy: { mangaId: 'asc' },
      take: PAGE_SIZE,
      select: {
        mangaId: true,
        mediaId: true,
        mangaName: true,
        title: true,
        author: true,
        describe: true,
        mangaTags: { select: { tag: { select: { tagName: true } } } },
      },
    })
    if (!rows_batch.length) break
    cursor = rows_batch[rows_batch.length - 1].mangaId
    for (const row of rows_batch) {
      rows.push(row)
      inspected++
      if (opts.limit > 0 && inspected >= opts.limit) return rows
    }
    if (opts.mangaId) break
  }
  return rows
}

function make_report_entry(row, match, updates) {
  return {
    mangaId: row.mangaId,
    mediaId: row.mediaId,
    mangaName: row.mangaName,
    title: row.title,
    source: match.source,
    sourceId: match.sourceId,
    remoteTitle: match.titles?.[0] || '',
    score: match.score,
    fields: updates,
  }
}

async function resolve_tag_ids(prisma, tagNames) {
  const unique = [...new Set(tagNames)].filter(Boolean)
  const tagMap = new Map()
  if (!unique.length) return tagMap
  const existing = await prisma.tag.findMany({ where: { tagName: { in: unique } } })
  for (const tag of existing) {
    const prev = tagMap.get(tag.tagName)
    // 优先复用全局标签（userId=null），否则复用第一个已有标签。
    if (!prev || (prev.userId !== null && tag.userId === null)) tagMap.set(tag.tagName, tag)
  }
  for (const name of unique) {
    if (tagMap.has(name)) continue
    const created = await prisma.tag.create({ data: { tagName: name, userId: null } })
    tagMap.set(name, created)
  }
  return tagMap
}

async function apply_candidates(prisma, candidates) {
  const tagMap = await resolve_tag_ids(
    prisma,
    candidates.flatMap((candidate) => candidate.fields?.tags || [])
  )
  let updatedManga = 0
  let addedTags = 0
  for (const candidate of candidates) {
    const fields = candidate.fields || {}
    const data = {}
    if (typeof fields.author === 'string' && fields.author.trim()) data.author = fields.author.trim()
    if (typeof fields.describe === 'string' && fields.describe.trim()) data.describe = fields.describe.trim()
    if (Object.keys(data).length) {
      const result = await prisma.manga.updateMany({
        where: {
          mangaId: candidate.mangaId,
          deleteFlag: 0,
        },
        data,
      })
      updatedManga += result.count
    }
    for (const tagName of fields.tags || []) {
      const tag = tagMap.get(tagName)
      if (!tag) continue
      try {
        await prisma.mangaTag.upsert({
          where: { mangaId_tagId: { mangaId: candidate.mangaId, tagId: tag.tagId } },
          update: {},
          create: { mangaId: candidate.mangaId, tagId: tag.tagId },
        })
        addedTags++
      } catch (error) {
        if (error?.code !== 'P2002') throw error
      }
    }
  }
  return { updatedManga, addedTags }
}

async function main() {
  const opts = parse_cli(process.argv.slice(2))
  if (opts.help) {
    print_help()
    return
  }
  if (opts.selfTest) {
    run_self_test()
    return
  }
  if (opts.fromReport && opts.apply && opts.dryRun) {
    throw new Error('--from-report 与 --dry-run 不能同时使用')
  }

  if (opts.fromReport) {
    const raw = JSON.parse(await readFile(opts.fromReport, 'utf8'))
    const candidates = Array.isArray(raw) ? raw : raw?.candidates
    if (!Array.isArray(candidates)) throw new Error('报告格式无效：缺少 candidates 数组')
    if (!opts.apply) {
      console.log(`[metadata] report=${opts.fromReport} candidates=${candidates.length}（dry-run，未写入；加 --apply 执行）`)
      return
    }
    const { PrismaClient } = await import('@prisma/client')
    const prisma = new PrismaClient()
    try {
      const { updatedManga, addedTags } = await apply_candidates(prisma, candidates)
      console.log(`[metadata] applied report candidates=${candidates.length} updatedManga=${updatedManga} addedTags=${addedTags}`)
    } finally {
      await prisma.$disconnect().catch(() => {})
    }
    return
  }

  const { PrismaClient } = await import('@prisma/client')
  const prisma = new PrismaClient()
  const throttle = new SourceThrottle(opts.delayMs, opts.sources)
  const report = []
  let scanned = 0
  let matched = 0
  let noMatch = 0
  let noUpdates = 0
  let failed = 0
  const networkErrorsBefore = opts.errors

  try {
    const rows = await load_rows(prisma, opts)
    for (const row of rows) {
      scanned++
      const localTitles = [row.title, row.mangaName].filter(Boolean)
      const match = await find_match(localTitles, opts, throttle)
      if (!match) {
        noMatch++
        continue
      }
      const updates = build_updates(row, match, {
        fields: opts.fields,
        overwrite: opts.overwrite,
        maxTags: opts.maxTags,
        maxDescription: opts.maxDescription,
      })
      if (!Object.keys(updates).length) {
        noUpdates++
        continue
      }
      matched++
      const entry = make_report_entry(row, match, {
        ...(updates.tags ? { tags: updates.tags } : {}),
        ...(updates.describe ? { describe: updates.describe } : {}),
        ...(updates.author ? { author: updates.author } : {}),
      })
      report.push(entry)
      console.log(
        `[metadata] #${row.mangaId} ${JSON.stringify(row.title || row.mangaName)} <- ${match.source}#${match.sourceId}` +
          ` score=${match.score.toFixed(3)} remote=${JSON.stringify(match.titles?.[0] || '')}` +
          ` author=${JSON.stringify(updates.author || '')} tags=${JSON.stringify(updates.tags || [])}` +
          ` describe=${updates.describe ? `${updates.describe.length}字` : '-'}`
      )
    }

    if (opts.report) {
      await writeFile(
        opts.report,
        JSON.stringify(
          {
            version: 1,
            generatedAt: new Date().toISOString(),
            source: opts.sources,
            minScore: opts.minScore,
            candidates: report,
          },
          null,
          2
        ) + '\n'
      )
    }

    console.log(
      `[metadata] scanned=${scanned} matched=${matched} noMatch=${noMatch} noUpdates=${noUpdates}` +
        ` networkErrors=${opts.errors - networkErrorsBefore} candidates=${report.length}`
    )

    if (opts.apply) {
      const { updatedManga, addedTags } = await apply_candidates(prisma, report)
      console.log(`[metadata] applied candidates=${report.length} updatedManga=${updatedManga} addedTags=${addedTags}`)
    } else {
      console.log(
        `[metadata] dry-run：未写入数据库。复核后使用 --apply，或用 --report 导出、人工确认后 --from-report=... --apply。`
      )
    }
    if (opts.errors - networkErrorsBefore > 0) failed = 1
  } finally {
    await prisma.$disconnect().catch(() => {})
  }
  if (failed) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[metadata] ERROR: ${normalize_remote_error(error)}`)
    process.exitCode = 1
  })
}
