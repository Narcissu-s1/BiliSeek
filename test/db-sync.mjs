// 在临时浏览器上下文中直接测试生产存储层，不访问个人资料或外部服务。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const bundle = await build({
  entryPoints: [resolve(import.meta.dirname, '../src/db.ts')],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'db',
})
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || (existsSync(edge) ? edge : undefined),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1'],
})
try {
  const page = await browser.newPage()
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.goto('https://biliseek.invalid/')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const result = await page.evaluate(async () => {
    const data = await db.loadMetadata('42')
    const count = 13001
    const models = ['m', 'm2']
    data.videos = Array.from({ length: count }, (_, i) => ({ bvid: 'BV' + i, title: '视频' + i }))
    for (const [index, model] of models.entries()) {
      const rows = (data.vectors[model] = new Map())
      for (const [i, { bvid }] of data.videos.entries()) {
        rows.set(bvid, {
          title: Float32Array.of(index, i),
          combined: Float32Array.of(-i, index),
          titleHash: bvid,
          combinedHash: model,
        })
      }
    }
    await db.saveSnapshot(data)
    const other = await db.loadMetadata('420')
    other.videos = data.videos.slice(0, 1)
    other.vectors.m = new Map([['BV0', data.vectors.m.get('BV0')]])
    await db.saveSnapshot(other)
    await db.savePairs(data, 'm', other.vectors.m)

    let recording = true
    let abort = false
    const operations = []
    const visited = []
    const proto = IDBObjectStore.prototype
    for (const name of [
      'get',
      'getAll',
      'getAllKeys',
      'openCursor',
      'openKeyCursor',
      'put',
      'delete',
      'clear',
    ]) {
      const original = proto[name]
      proto[name] = function (...args) {
        const req = original.apply(this, args)
        if (this.name !== 'vectors') return req
        if (abort && name === 'delete') {
          abort = false
          req.onsuccess = () => this.transaction.abort()
        }
        if (recording) {
          operations.push(name === 'delete' ? [name, args[0]] : [name])
          if (name === 'openKeyCursor')
            req.addEventListener('success', () => {
              if (req.result) visited.push(req.result.key[1])
            })
        }
        return req
      }
    }
    const meta = await db.loadMetadata(data.uid)
    const versionMatches = meta.updatedAt === data.updatedAt
    meta.updatedAt++
    meta.folders = [{ id: '1', title: '改名', count }]
    await db.saveSync(meta, new Set())
    const metadataOps = operations.length
    meta.videos[0].title = '新标题'
    meta.updatedAt++
    const removed = new Set(['BV0', 'BV13000'])
    await db.saveSync(meta, removed)
    recording = false

    // 在首个删除请求完成后强制取消事务，确认元数据和向量一起回滚。
    abort = true
    let rolledBack = false
    try {
      await db.saveSync({ ...meta, videos: [], updatedAt: meta.updatedAt + 1 }, new Set(['BV1']))
    } catch {
      rolledBack = true
    }
    const saved = await db.loadSnapshot(data.uid)
    const untouched = await db.loadSnapshot(other.uid)
    // 合并已有向量、一个新增键和一个移除键，验证只向对应模型写入差异。
    const merged = { ...saved, vectors: { ...saved.vectors, m: new Map(saved.vectors.m) } }
    merged.vectors.m.delete('BV1')
    merged.vectors.m.set('BV0', data.vectors.m.get('BV0'))
    const offset = operations.length
    recording = true
    await db.saveMerged(saved, merged)
    recording = false
    const mergeOps = operations.splice(offset)
    const joined = await db.loadSnapshot(data.uid)
    const mergeIntact =
      !joined.vectors.m.has('BV1') &&
      joined.vectors.m.has('BV0') &&
      joined.vectors.m2.has('BV1') &&
      !joined.vectors.m2.has('BV0')
    const intact = models.every((model) => {
      const rows = saved.vectors[model]
      if (rows.size !== count - removed.size) return false
      for (const [bv, pair] of data.vectors[model]) {
        if (removed.has(bv)) {
          if (rows.has(bv)) return false
          continue
        }
        const copy = rows.get(bv)
        if (!copy || copy.titleHash !== pair.titleHash || copy.combinedHash !== pair.combinedHash)
          return false
        for (const field of ['title', 'combined']) {
          const bytes = new Uint8Array(copy[field].buffer)
          if (!new Uint8Array(pair[field].buffer).every((byte, i) => bytes[i] === byte)) return false
        }
      }
      return true
    })
    return {
      versionMatches,
      metadataOps,
      mergeOps,
      mergeIntact,
      operations,
      visited,
      intact,
      rolledBack,
      metadataMatches: JSON.stringify({ ...saved, vectors: {} }) === JSON.stringify(meta),
      otherIntact: untouched.vectors.m.has('BV0'),
    }
  })
  assert.deepEqual(result, {
    versionMatches: true,
    metadataOps: 0,
    mergeOps: [['delete', ['42', 'm', 'BV1']], ['put']],
    mergeIntact: true,
    operations: [
      ['openKeyCursor'],
      ['delete', ['42', 'm', 'BV0']],
      ['delete', ['42', 'm', 'BV13000']],
      ['delete', ['42', 'm2', 'BV0']],
      ['delete', ['42', 'm2', 'BV13000']],
    ],
    visited: ['m', 'm2'],
    intact: true,
    rolledBack: true,
    metadataMatches: true,
    otherIntact: true,
  })
  console.log(
    '13,001 条双模型同步通过。元数据更新未触碰向量，两个 BV 只删四键，其他账号、向量字节和事务回滚验证通过。',
    browser.version()
  )
} finally {
  await browser.close()
}
