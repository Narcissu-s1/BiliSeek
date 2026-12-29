import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { syncDav } from '../src/archive.ts'
import { testDav } from '../src/dav.ts'
import type { Snapshot, Video } from '../src/types.ts'

const model = 'a'.repeat(64)
function fixture(bvid: string): Snapshot {
  const video: Video = {
    bvid,
    title: '标题' + bvid,
    intro: '同主题',
    cover: '',
    author: '作者',
    duration: 20,
    status: 'active',
    folders: ['3'],
    updatedAt: 100,
    favTime: 99,
  }
  const pair = {
    title: Float32Array.of(1, 0),
    combined: Float32Array.of(0, 1),
    titleHash: 'tt',
    combinedHash: 'cc',
  }
  return {
    uid: '36',
    folders: [{ id: '3', title: '收藏', count: 1 }],
    videos: [video],
    vectors: { [model]: new Map([[bvid, pair]]) },
    tombstones: {},
    updatedAt: 101,
  }
}

test('本地 HTTP WebDAV 双设备增量、离线更改、删除冲突、重新收藏和损坏保护', async (t) => {
  const uploads: string[] = []
  const files = new Map<string, Buffer>()
  const downloads: string[] = []
  let rejectBatch = false
  const server = createServer(async (req, res) => {
    const name = req.url!.split('/').at(-1)!
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('甲:密钥').toString('base64'))
    if (req.url === '/backup/') {
      assert.equal(req.method, 'PROPFIND')
      assert.equal(req.headers.depth, '0')
      res.writeHead(207).end('<d:multistatus xmlns:d="DAV:"><d:collection/></d:multistatus>')
      return
    }
    assert.match(req.url!, /^\/backup\/BiliSeek-36\//)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    if (req.method === 'MKCOL') res.writeHead(files.size ? 405 : 201).end()
    else if (req.method === 'PROPFIND') {
      assert.equal(req.headers.depth, '1')
      const links = [...files.keys()]
        .map((key) => '<d:response><d:href>/backup/BiliSeek-36/' + key + '</d:href></d:response>')
        .join('')
      res.writeHead(207).end('<d:multistatus xmlns:d="DAV:">' + links + '</d:multistatus>')
    } else if (req.method === 'GET' && files.has(name)) {
      downloads.push(name)
      res.writeHead(200).end(files.get(name))
    } else if (req.method === 'PUT') {
      assert.equal(req.headers['if-none-match'], '*')
      if (rejectBatch && name.endsWith('.json')) return res.writeHead(503).end()
      if (files.has(name)) return res.writeHead(412).end()
      files.set(name, Buffer.concat(chunks))
      uploads.push(name)
      res.writeHead(201).end()
    } else res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const config = {
    url: 'http://127.0.0.1:' + server.address().port + '/backup',
    username: '甲',
    password: '密钥',
  }
  await testDav(config)
  assert.equal(files.size, 0)
  const progress: number[] = []
  const a = await syncDav(fixture('BV1'), config, 'A', undefined, (done, total) => progress.push(done / total))
  assert.equal(progress[0], 0)
  assert.equal(progress.at(-1), 1)
  const b = await syncDav(fixture('BV2'), config, 'B')
  assert.equal(b.videos.length, 2)
  assert.equal(b.vectors[model].size, 2)
  assert.equal(uploads.filter((s) => s.endsWith('.zip')).length, 2)
  const merged = await syncDav(a, config, 'A')
  assert.deepEqual(merged, b)
  downloads.length = 0
  const count = uploads.length
  await syncDav(merged, config, 'A')
  assert.equal(uploads.length, count)
  assert.equal(downloads.filter((s) => s.endsWith('.zip')).length, 0)

  const now = Date.now()
  merged.tombstones.BV1 = now
  Object.assign(
    merged.videos.find((v) => v.bvid === 'BV1')!,
    {
      status: 'trash',
      updatedAt: now,
      deletedAt: now,
      folders: [],
    }
  )
  await syncDav(merged, config, 'A')
  let conflicts = 0
  const resolved = await syncDav(b, config, 'B', (n) => (conflicts = n))
  assert.equal(conflicts, 1)
  assert.equal(resolved.videos.find((v) => v.bvid === 'BV1')!.status, 'trash')
  const archived = fixture('BV1')
  Object.assign(archived.videos[0], { status: 'invalid', archived: true, updatedAt: now })
  const protectedCopy = await syncDav(archived, config, 'E')
  assert.equal(protectedCopy.videos.find((v) => v.bvid === 'BV1')!.archived, true)
  assert.deepEqual(protectedCopy.vectors[model].get('BV1'), archived.vectors[model].get('BV1'))
  const fresh = fixture('BV1')
  fresh.videos[0].favTime = now + 3000
  fresh.videos[0].updatedAt = now + 3000
  const restored = await syncDav(fresh, config, 'C')
  assert.equal(restored.videos[0].status, 'active')
  assert.equal(restored.tombstones.BV1, undefined)

  rejectBatch = true
  await assert.rejects(syncDav(fixture('BV3'), config, 'D'), /503/)
  rejectBatch = false
  const retry = await syncDav(restored, config, 'C')
  assert.equal(retry.videos.length, 2)
  for (const key of files.keys()) if (key.endsWith('.zip')) files.set(key, Buffer.from('bad'))
  const local = fixture('BV4')
  await assert.rejects(syncDav(local, config, 'D'), /损坏/)
  assert.deepEqual(local, fixture('BV4'))
})
