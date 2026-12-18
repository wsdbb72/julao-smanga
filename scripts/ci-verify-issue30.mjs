#!/usr/bin/env node
/**
 * CI 专用（Issue #30）：验证最终镜像内同名双层嵌套目录
 * `cos/<manga>/<外层目录>/<同名内层目录>/*.jpg` 的定向扫描发现与幂等重扫：
 * - 显式 manga_chapter_image + mangaTarget 将每层识别为 1 个目录章节；
 * - auto（template-v2）保留低分 exact-target 候选并识别章节；
 * - 固定旧模板不匹配时回退到 category_manga_chapter_image 并记录 info；
 * - 低分 exact target 模板绕过 40 分置信阈值；
 * - DB 已有内层/外层同名路径均可 reconcile 复用，buildChapterSyncPlan 幂等（new=0/deleted=0）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ScanDiscoveryService from './app/services/scan/scan_discovery_service.js'
import { buildChapterSyncPlan } from './app/services/scan/scan_chapter_plan.js'
import { reconcileSameNameNestedChapterPaths } from './app/services/scan/scan_chapter_reconcile.js'

function writeImages(dir, count) {
  fs.mkdirSync(dir, { recursive: true })
  for (let index = 1; index <= count; index += 1) {
    fs.writeFileSync(
      path.join(dir, `${String(index).padStart(3, '0')}.jpg`),
      Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    )
  }
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smanga-issue30-ci-'))
  const cos = path.join(root, 'cos')
  const manga = path.join(cos, 'titi')
  const names = ['titi 紫内衣 34P1V140MB', 'titi 白皇后 73P325MB']
  for (const [index, name] of names.entries()) {
    writeImages(path.join(manga, name, name), index === 0 ? 3 : 2)
  }
  return { root, cos, manga, names }
}

const discover = (input) =>
  new ScanDiscoveryService().discoverPath({
    mediaType: 0,
    directoryFormat: 0,
    metadataProfileKey: 'none',
    ignoreHiddenFiles: true,
    isCloudMedia: 0,
    engine: 'template-v2',
    ...input,
  })

const fixture = createFixture()
try {
  const fixed = discover({
    pathContent: fixture.cos,
    scanTemplateKey: 'manga_chapter_image',
    mangaTarget: fixture.manga,
  })
  assert.equal(fixed.ok, true)
  assert.equal(fixed.filesystemComplete, true)
  assert.equal(fixed.template.key, 'manga_chapter_image')
  assert.equal(fixed.mangas.length, 1)
  assert.equal(fixed.mangas[0].mangaPath, fixture.manga)
  assert.equal(fixed.mangas[0].chapters.length, 2)
  assert.deepEqual(
    fixed.mangas[0].chapters.map((chapter) => chapter.chapterPath).sort(),
    fixture.names.map((name) => path.join(fixture.manga, name)).sort()
  )
  assert.deepEqual(
    fixed.mangas[0].chapters.map((chapter) => chapter.chapterType),
    ['img', 'img']
  )

  const auto = discover({
    pathContent: fixture.cos,
    scanTemplateKey: 'auto',
    mangaTarget: fixture.manga,
  })
  assert.equal(auto.ok, true)
  assert.equal(auto.template.key, 'manga_chapter_image')
  assert.equal(auto.mangas.length, 1)
  assert.equal(auto.mangas[0].chapters.length, 2)

  const fallback = discover({
    pathContent: fixture.root,
    scanTemplateKey: null,
    mangaTarget: fixture.manga,
  })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.template.key, 'category_manga_chapter_image')
  assert.equal(fallback.mangas.length, 1)
  assert.equal(fallback.mangas[0].chapters.length, 2)
  assert.ok(
    fallback.items.some((item) => item.reasonCode === 'SCAN_TEMPLATE_TARGET_FALLBACK'),
    'targeted template fallback must be reported'
  )

  const thresholdRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smanga-issue30-threshold-ci-'))
  try {
    const cos = path.join(thresholdRoot, 'cos')
    const manga = path.join(cos, 'nested-manga')
    writeImages(path.join(manga, 'layer-one', 'inner-one'), 1)
    writeImages(path.join(manga, 'layer-two', 'inner-two'), 1)
    const lowScore = discover({
      pathContent: cos,
      scanTemplateKey: 'auto',
      mangaTarget: manga,
    })
    assert.equal(lowScore.ok, true)
    assert.equal(lowScore.template.key, 'manga_volume_chapter_image')
    assert.equal(lowScore.mangas.length, 1)
    assert.equal(lowScore.mangas[0].chapters.length, 2)
    assert.ok(lowScore.mangas[0].scanScore < 40, 'fixture must stay below confidence threshold')
  } finally {
    fs.rmSync(thresholdRoot, { recursive: true, force: true })
  }

  const existingInner = fixture.names.map((name, index) => ({
    chapterId: 371703 + index,
    chapterName: `${name} - ${name}`,
    chapterPath: path.join(fixture.manga, name, name),
    chapterType: 'image',
    picNum: index === 0 ? 3 : 2,
  }))
  const discoveredOuter = fixture.names.map((name) => ({
    chapterName: name,
    chapterPath: path.join(fixture.manga, name),
    chapterType: 'img',
    fileName: name,
    isDirectory: true,
  }))
  const isDir = (physical) => fs.statSync(physical).isDirectory()

  const reconciled = reconcileSameNameNestedChapterPaths(
    discoveredOuter,
    existingInner,
    (item) => item.chapterPath,
    (stored) => stored,
    isDir
  )
  assert.deepEqual(
    reconciled.map((item) => item.chapterPath).sort(),
    existingInner.map((item) => item.chapterPath).sort()
  )
  const plan = buildChapterSyncPlan(reconciled, existingInner, (item) => item.chapterPath)
  assert.equal(plan.newChapters.length, 0)
  assert.equal(plan.deletedChapters.length, 0)
  assert.equal(plan.existingMatches.length, 2)

  const reverse = reconcileSameNameNestedChapterPaths(
    fixture.names.map((name) => ({
      chapterName: name,
      chapterPath: path.join(fixture.manga, name),
      chapterType: 'img',
      isDirectory: true,
    })),
    [existingInner[0]],
    (item) => item.chapterPath,
    (stored) => stored,
    isDir
  )
  assert.equal(reverse[0].chapterPath, existingInner[0].chapterPath)

  console.log('[issue30-ci] same-name nested directory discovery, fallback and idempotent rescan OK')
} finally {
  fs.rmSync(fixture.root, { recursive: true, force: true })
}
