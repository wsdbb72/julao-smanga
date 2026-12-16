import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { getPseThumbnail, pseCacheFile } from './app/services/pse_cache_service.js'

async function readStream(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'smanga-pse-ci-'))
try {
  const source = path.join(dir, 'page.png')
  await sharp({ create: { width: 1200, height: 1600, channels: 3, background: '#336699' } })
    .png()
    .toFile(source)
  const stat = await fs.stat(source)
  const cacheDirectory = path.join(dir, 'cache')
  const options = {
    chapterId: 1,
    page: 1,
    width: 400,
    sourcePath: source,
    sourceStat: stat,
    directory: cacheDirectory,
    budgetBytes: 64 * 1024 * 1024,
  }

  const first = await getPseThumbnail(options)
  if (!first || first.cache !== 'miss' || !Buffer.isBuffer(first.body)) {
    throw new Error('Expected first PSE thumbnail request to be a cache miss Buffer')
  }
  const second = await getPseThumbnail(options)
  if (!second || second.cache !== 'hit' || Buffer.isBuffer(second.body)) {
    throw new Error('Expected second PSE thumbnail request to be a cache hit stream')
  }
  const cached = await readStream(second.body)
  if (!cached.equals(first.body)) throw new Error('Cached PSE thumbnail bytes differ from first encode')

  const meta = await sharp(first.body).metadata()
  if (meta.format !== 'jpeg' || meta.width !== 400) {
    throw new Error(`Unexpected resized output: format=${meta.format} width=${meta.width}`)
  }
  const cacheFile = pseCacheFile(1, 1, 400, source, stat, cacheDirectory)
  const cacheStat = await fs.stat(cacheFile)
  if (cacheStat.size !== first.body.length) throw new Error('Cache file size mismatch')
  console.log(`[pse-cache-ci] miss->hit OK (${meta.width}x${meta.height} JPEG, ${first.body.length}B)`)
} finally {
  await fs.rm(dir, { recursive: true, force: true })
}
