import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { scan } from '../src/bili.ts'
import type { Snapshot, VectorPair } from '../src/types.ts'

// 每次模拟请求等待 5 毫秒，统计整个 scan 的耗时与同时在途请求数，不接入真实账号。
const local = new Map<string, unknown>()
const store = {
  get: (key: string) => ({ result: local.get(key) }),
  put: (value: unknown, key: string) => local.set(key, value),
  delete: (key: string) => local.delete(key),
}
function transaction() {
  const tx = { objectStore: () => store, oncomplete: () => {} }
  queueMicrotask(() => tx.oncomplete())
  return tx
}
globalThis.indexedDB = {
  open() {
    const request = { result: { transaction }, onsuccess: () => {} }
    queueMicrotask(() => request.onsuccess())
    return request
  },
} as unknown as IDBFactory
const latency = 5

function item(id: number, type = 2) {
  const bvid = 'BV' + String(id).padStart(10, '0')
  return { id, type, bvid, title: '视频' + id, intro: '简介' + id, attr: 0, fav_time: 1700000000 + id }
}

function fixture(mixed = false, large = false) {
  local.clear()
  const vectors = new Map<string, VectorPair>()
  const data: Snapshot = {
    uid: '100',
    folders: [],
    videos: [],
    vectors: { model: vectors },
    tombstones: {},
    updatedAt: 1000,
  }
  const total = large ? 12969 : 13001
  let serial = total
  const counts = large
    ? [4973, ...Array.from({ length: 60 }, (_, i) => (i < 16 ? 134 : 133))]
    : [601, ...Array(62).fill(200)]
  const remote = counts.map((count: number, i) => {
    const id = String(i + 1)
    data.folders.push({ id, title: '夹' + id, count })
    return Array.from({ length: count }, (_, j) => {
      const row = item(serial--, mixed && j === count - 1 ? 21 : 2)
      if (row.type !== 2) return row
      const { bvid, title, intro } = row
      data.videos.push({
        bvid,
        title,
        intro,
        author: '',
        cover: '',
        duration: 0,
        favTime: row.fav_time * 1000,
        folders: [id],
        status: 'active',
        updatedAt: 1000,
      })
      vectors.set(bvid, {
        title: Float32Array.of(1, row.id),
        combined: Float32Array.of(row.id, 1),
        titleHash: 't' + bvid,
        combinedHash: 'c' + bvid,
      })
      return row
    })
  })
  const original = structuredClone(vectors)
  assert.equal(data.videos.length, total - (mixed ? counts.length : 0))

  async function measure(name: string, mode: 'increment' | 'full') {
    let active = 0
    let peak = 0
    const requests = { 登录: 0, 夹列表: 0, 编号: 0, 分页: 0, 详情: 0, 简介: 0 }
    const ok = (data: unknown) => Response.json({ code: 0, data })
    globalThis.fetch = async (input, init) => {
      assert.equal(init?.method ?? 'GET', 'GET')
      const url = new URL(String(input))
      assert.equal(url.origin, 'https://api.bilibili.com')
      active++
      peak = Math.max(peak, active)
      await delay(latency)
      active--
      const params = url.searchParams
      const id = Number(params.get('media_id'))
      const rows = remote[id - 1]
      switch (url.pathname) {
        case '/x/web-interface/nav':
          requests.登录++
          return ok({ mid: 100, isLogin: true })
        case '/x/v3/fav/folder/created/list-all':
          requests.夹列表++
          return ok({
            count: remote.length,
            list: remote.map((group, i) => ({ id: i + 1, title: '夹' + (i + 1), media_count: group.length })),
          })
        case '/x/v3/fav/resource/ids': {
          requests.编号++
          const offset = (Number(params.get('pn')) - 1) * 1000
          const batch = rows.slice(offset, offset + 1000)
          return ok(batch.map(({ id, type, bvid }) => (type === 2 ? { id, type, bvid } : { id, type })))
        }
        case '/x/v3/fav/resource/list': {
          requests.分页++
          const size = Number(params.get('ps'))
          assert.equal(size, 40)
          const end = size * Number(params.get('pn'))
          return ok({
            info: { id, mid: 100, media_count: rows.length },
            medias: rows.slice(end - size, end),
            has_more: end < rows.length,
          })
        }
        case '/x/web-interface/archive/desc':
        case '/x/web-interface/view': {
          const row = remote.flat().find((v) => v.bvid === params.get('bvid'))
          assert.ok(row)
          if (url.pathname.endsWith('/desc')) {
            requests.简介++
            return ok(row.intro)
          }
          requests.详情++
          return ok({ ...row, desc: row.intro })
        }
        default:
          throw new Error('未模拟的接口 ' + url.pathname)
      }
    }
    const start = performance.now()
    const result = await scan(data, null, mode, async () => {})
    const elapsed = Math.round(performance.now() - start)
    assert.equal(result.complete, true)
    const batches = remote.reduce((sum, rows) => sum + Math.ceil(rows.length / 1000), 0)
    assert.equal(requests.编号, mode === 'increment' ? batches : 0)
    assert.equal(active, 0)
    assert.equal(peak, mode === 'increment' ? Math.min(batches, 65) : 8)
    local.delete('scan:' + data.uid)
    assert.equal(data.vectors.model.size, original.size)
    for (const [bv, pair] of original) assert.deepEqual(data.vectors.model.get(bv), pair)
    const total = Object.values(requests).reduce((sum, n) => sum + n, 0)
    console.log(
      JSON.stringify({
        场景: name,
        ...requests,
        总请求: total,
        并发峰值: peak,
        模拟延迟毫秒: latency,
        耗时毫秒: elapsed,
      })
    )
    return requests
  }
  return { data, remote, measure }
}

{
  const { data, remote, measure } = fixture()
  const stable = await measure('增量 · 无变化', 'increment')
  assert.equal(stable.分页 + stable.详情, 0)
  const added = Array.from({ length: 20 }, (_, i) => item(13021 - i))
  remote[0].unshift(...added)
  const plus = await measure('增量 · 同夹新增 20 条', 'increment')
  assert.equal(plus.分页, 1)
  assert.equal(data.videos.length, 13021)
  for (const row of added) {
    const v = data.videos.find((v) => v.bvid === row.bvid)
    assert.deepEqual(v?.folders, ['1'])
    assert.equal(v?.title, row.title)
    assert.equal(v?.intro, row.intro)
  }
}
{
  const { data, measure } = fixture(true)
  const first = await measure('增量 · 每夹含一条非视频，首次', 'increment')
  assert.equal(first.分页 + first.详情, 0)
  const next = await measure('增量 · 每夹含一条非视频，复查', 'increment')
  assert.equal(data.videos.length, 12938)
  assert.equal(next.分页 + next.详情, 0)
}
{
  const { data, remote, measure } = fixture()
  const removed = remote[0].pop()!
  const added = item(13002)
  remote[0].unshift(added)
  const replaced = await measure('增量 · 同数替换 1 条', 'increment')
  assert.equal(replaced.分页, 1)
  assert.equal(data.videos.find((v) => v.bvid === removed.bvid)?.status, 'trash')
  assert.deepEqual(data.videos.find((v) => v.bvid === added.bvid)?.folders, ['1'])
  assert.equal(data.videos.filter((v) => v.status === 'active').length, 13001)
}
{
  const { data, remote, measure } = fixture()
  const moved = remote[0].pop()!
  remote[1].unshift(moved)
  const transfer = await measure('增量 · 跨夹移动 1 条', 'increment')
  assert.equal(transfer.分页 + transfer.详情, 0)
  assert.deepEqual(data.videos.find((v) => v.bvid === moved.bvid)?.folders, ['2'])
  assert.equal(data.videos.length, 13001)
}
{
  const { data, remote, measure } = fixture()
  const a = remote[0].pop()!
  const b = remote[1].pop()!
  remote[0].unshift(b)
  remote[1].unshift(a)
  const swapped = await measure('增量 · 两夹等量互换', 'increment')
  assert.equal(swapped.分页 + swapped.详情, 0)
  assert.deepEqual(data.videos.find((v) => v.bvid === a.bvid)?.folders, ['2'])
  assert.deepEqual(data.videos.find((v) => v.bvid === b.bvid)?.folders, ['1'])
  assert.equal(data.videos.length, 13001)
}
{
  const { data, measure } = fixture()
  const full = await measure('全量核对 · 无变化', 'full')
  assert.equal(full.分页, 326)
  assert.equal(data.videos.length, 13001)
  assert.ok(data.videos.every((v) => v.status === 'active'))
}
{
  const { data, remote, measure } = fixture(false, true)
  const stable = await measure('增量 · 61 夹含 4973 条大夹，无变化', 'increment')
  assert.equal(stable.编号, 65)
  assert.equal(stable.分页 + stable.详情 + stable.简介, 0)
  const replaced = remote[0][4960]
  remote[0][4960] = item(13002)
  const update = await measure('增量 · 大夹第 125 页等量替换 1 条', 'increment')
  assert.equal(update.分页, 1)
  assert.equal(update.详情 + update.简介, 0)
  assert.equal(data.videos.find((v) => v.bvid === replaced.bvid)?.status, 'trash')
  assert.deepEqual(data.videos.find((v) => v.bvid === item(13002).bvid)?.folders, ['1'])
}
