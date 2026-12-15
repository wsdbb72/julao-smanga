#!/usr/bin/env node
/**
 * CI 专用：验证最终镜像内的 RAR / 7z 解压链路。
 * - 7z：用镜像内 Alpine 7zip 的 /usr/bin/7z 创建真实 7z 包，经 chapter_archive_service 解压并校验内容
 * - rar：解压 workflow 挂载的 FolderTest.rar（来自 MIT 许可的 node-unrar.js 测试夹具）
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extract_chapter_archive } from './app/services/chapter_archive_service.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smanga-archive-ci-'))
try {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWioAAAAASUVORK5CYII=',
    'base64'
  )
  const src = path.join(tmp, 'src')
  fs.mkdirSync(src)
  fs.writeFileSync(path.join(src, '1.png'), png)

  const sevenZipPath = path.join(tmp, 'test.7z')
  execFileSync('7z', ['a', '-bd', sevenZipPath, '1.png'], { cwd: src, stdio: 'ignore' })
  assert.ok(fs.existsSync(sevenZipPath), '7z archive was not created')

  const { createRequire } = await import('node:module')
  const Seven = createRequire(import.meta.url)('node-7z')
  const listed = await new Promise((resolve, reject) => {
    const files = []
    const stream = Seven.list(sevenZipPath)
    stream.on('data', (entry) => entry?.file && files.push(entry.file))
    stream.on('end', () => resolve(files))
    stream.on('error', reject)
  })
  assert.ok(listed.some((name) => String(name).endsWith('1.png')), `7z list missing 1.png: ${listed}`)

  const out7z = path.join(tmp, 'out7z')
  await extract_chapter_archive('7z', sevenZipPath, out7z)
  assert.ok(fs.existsSync(path.join(out7z, '1.png')), '7z extraction missing 1.png')
  assert.deepEqual(fs.readFileSync(path.join(out7z, '1.png')), png)
  console.log('[archive-ci] 7z create/list/extract OK')

  const rarPath = process.env.RAR_FIXTURE || '/tmp/FolderTest.rar'
  assert.ok(fs.existsSync(rarPath), `RAR fixture missing: ${rarPath}`)
  const outRar = path.join(tmp, 'outrar')
  await extract_chapter_archive('rar', rarPath, outRar)
  const extracted = fs.readdirSync(outRar, { recursive: true }).map(String)
  assert.ok(extracted.some((file) => file.endsWith('long.txt')), `RAR extraction incomplete: ${extracted}`)
  console.log('[archive-ci] RAR extract OK')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
