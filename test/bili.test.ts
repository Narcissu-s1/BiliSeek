import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { maybeCut, reconcile, reusableTitles, scan } from '../src/bili.ts'
import { cancelClean, runClean } from '../src/cleanup.ts'
import type { Snapshot, Video, VectorPair } from '../src/types.ts'

// 只模拟 scan 在本地检查点上用到的 get/put 接口。所有网络调用由当前用例接管。
const checkpoints = new Map<string, unknown>()
const objectStore = {
  get: (key: string) => ({ result: structuredClone(checkpoints.get(key)) }),
  put: (value: unknown, key: string) => checkpoints.set(key, structuredClone(value)),
  delete: (key: string) => checkpoints.delete(key),
}
function transaction() {
  const tx = { objectStore: () => objectStore, oncomplete: () => {} }
  queueMicrotask(() => tx.oncomplete())
  return tx
}
const original = {
  indexedDB: globalThis.indexedDB,
  fetch: globalThis.fetch,
  setTimeout: globalThis.setTimeout,
}
globalThis.indexedDB = {
  open() {
    const req = { result: { transaction }, onsuccess: () => {} }
    queueMicrotask(() => req.onsuccess())
    return req
  },
} as unknown as IDBFactory
globalThis.setTimeout = ((callback: () => void) => queueMicrotask(callback)) as typeof setTimeout
beforeEach(() => checkpoints.clear())
after(() => {
  Object.assign(globalThis, original)
})

const folder = (id: string, count: number) => ({ id, title: '夹' + id, count })
const video = (bvid: string, more: Partial<Video> = {}): Video => ({
  bvid,
  title: '旧标题',
  intro: '旧简介',
  author: '作者',
  cover: '封面',
  duration: 60,
  favTime: 1000,
  status: 'active',
  folders: ['11'],
  updatedAt: 1,
  ...more,
})
function snapshot(...videos: Video[]): Snapshot {
  return {
    uid: '100',
    videos,
    folders: [folder('11', videos.length)],
    updatedAt: 10,
    tombstones: {},
    vectors: {
      model: new Map(
        videos.map((v) => [
          v.bvid,
          {
            title: Float32Array.of(1, 0),
            combined: Float32Array.of(0, 1),
            titleHash: 't',
            combinedHash: 'c',
          } satisfies VectorPair,
        ])
      ),
    },
  }
}

const entry = (bvid: string) => ({
  bvid,
  type: 2,
  attr: 0,
  title: '旧标题',
  intro: '旧简介',
  fav_time: 1,
})
function mockApi(
  counts: Record<string, number>,
  route: (path: string, args: URLSearchParams) => unknown,
  uid = '100'
) {
  const folders = Object.entries(counts).map(([id, media_count]) => ({
    id: Number(id),
    title: '夹' + id,
    media_count,
  }))
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    const path = url.pathname
    const body =
      path === '/x/web-interface/nav'
        ? { mid: Number(uid), isLogin: true }
        : path.endsWith('created/list-all')
          ? { count: folders.length, list: folders }
          : await route(path, url.searchParams)
    return body instanceof Response ? body : Response.json({ code: 0, data: body })
  }
}
const progress = async () => {}

test('确认后遇到站点拒绝、停止或换号时不会继续发清理请求，令牌仅能用一次', async (t) => {
  const session = new Map<string, unknown>()
  const priorChrome = globalThis.chrome
  t.after(() => Object.assign(globalThis, { chrome: priorChrome }))
  let login = '100'
  const posts: string[] = []
  let stop = false
  let blocked = true
  const updates: { busy: boolean; total?: number }[] = []
  Object.assign(globalThis, {
    chrome: {
      runtime: { sendMessage: async (event: { busy: boolean; total?: number }) => updates.push(event) },
      storage: {
        session: {
          get: async (key: string) => ({ [key]: session.get(key) }),
          set: async (data: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(data)) session.set(key, value)
          },
          remove: async (key: string) => session.delete(key),
        },
      },
      tabs: {
        query: async () => [{ id: 7 }],
        sendMessage: async (tab: number, m: { type: string; uid: string; folderId: string }) => {
          assert.equal(tab, 7)
          if (m.type === 'cleanPageReady') return { ready: true }
          assert.equal(m.type, 'cleanPageSubmit')
          if (m.uid !== login) return { error: '账号已切换', rejected: true }
          posts.push(m.folderId)
          if (blocked) return { error: 'B 站 HTTP 412', rejected: true }
          if (stop) await cancelClean('100')
          return { code: stop ? 0 : -412 }
        },
      },
    },
  })
  const data = snapshot(video('BV1'))
  const originalData = structuredClone(data)
  const load = async () => data
  const counts = Object.fromEntries(Array.from({ length: 63 }, (_, i) => [String(i + 11), 1]))
  mockApi(counts, () => [{ type: 2, bvid: 'BV1' }])
  checkpoints.set('scan:100', { page: 42 })
  async function previewToken() {
    const plan = await runClean('100', undefined, load)
    assert.ok('token' in plan)
    return plan.token
  }
  const token = await previewToken()
  const result = await runClean('100', token, load)
  assert.ok('failed' in result)
  assert.match(result.failed[0], /HTTP 412/)
  assert.ok(updates.some((event) => event.busy && event.total === 63))
  assert.equal(updates.at(-1)?.busy, false)
  assert.deepEqual(checkpoints.get('scan:100'), { page: 42 })
  assert.deepEqual(checkpoints.get('cleanGuard:100'), [])
  assert.equal(result.skipped.length, 62)
  await assert.rejects(runClean('100', token, load), /预览已失效/)
  assert.deepEqual(posts, ['11'])
  blocked = false
  const refused = await runClean('100', await previewToken(), load)
  assert.ok('failed' in refused)
  assert.match(refused.failed[0], /-412/)
  assert.deepEqual(posts, ['11', '11'])
  stop = true
  const stopped = await runClean('100', await previewToken(), load)
  assert.ok('done' in stopped)
  assert.equal(stopped.done.length, 1)
  assert.equal(stopped.skipped.length, 62)
  login = '999'
  const switched = await runClean('100', await previewToken(), load)
  assert.ok('failed' in switched)
  assert.match(switched.failed[0], /账号已切换/)
  assert.equal(posts.length, 3)
  assert.deepEqual(data, originalData)
})

test('站内失效清理保留旧记录和向量，跨 30 天、移除原夹后仍可重新收藏', () => {
  const db = snapshot(video('BV1', { status: 'invalid', archived: true }), video('BV2'))
  const pair = db.vectors.model.get('BV1')
  reconcile(db, db.folders, [video('BV1', { status: 'invalid' })], false, new Set(['11']), 1900)
  assert.equal(db.videos[0].archived, true)
  const scope = new Set(['22'])
  reconcile(db, [folder('22', 0)], [], true, scope, 2000)
  reconcile(db, [folder('22', 0)], [], true, scope, 2000 + 31 * 86400000)
  assert.equal(db.videos.length, 1)
  assert.equal(db.videos[0].status, 'invalid')
  assert.deepEqual(db.videos[0].folders, [])
  assert.deepEqual(db.videos[0].previousFolders, ['夹11'])
  assert.equal(db.tombstones.BV1, undefined)
  assert.equal(db.vectors.model.get('BV1'), pair)
  assert.equal(db.vectors.model.has('BV2'), false)
  reconcile(db, [folder('22', 1)], [video('BV1', { folders: ['22'] })], false, scope)
  assert.deepEqual(db.videos[0].folders, ['22'])
  assert.equal(db.videos[0].archived, undefined)
  assert.equal(db.videos[0].status, 'active')
  assert.equal(db.vectors.model.get('BV1'), pair)
})

test('清理响应中断后增量立即保护涉及且已确认缺失的记录，全量复查仍保留', async () => {
  const db = snapshot(video('BV1'), video('BV2'), video('BV3'))
  checkpoints.set('cleanGuard:100', ['BV1', 'BV2'])
  mockApi({ 11: 1 }, (path) =>
    path.endsWith('/ids') ? [entry('BV2')] : { has_more: false, medias: [entry('BV2')] }
  )
  await scan(db, null, 'increment', progress)
  assert.deepEqual(
    db.videos.map((v) => v.status),
    ['invalid', 'active', 'trash']
  )
  assert.equal(db.videos[0].archived, true)
  checkpoints.delete('cleanGuard:100')
  await scan(db, null, 'full', progress)
  assert.deepEqual(
    db.videos.map((v) => v.status),
    ['invalid', 'active', 'trash']
  )
  assert.equal(db.videos[0].archived, true)
  assert.equal(db.vectors.model.size, 3)
})

test('移夹保留向量，取消后进回收站，30 天后清理并阻止旧增量复活', () => {
  const db = snapshot(video('BV1'))
  const all = [folder('11', 0), folder('22', 1)]
  const scope = new Set(['11', '22'])
  reconcile(db, all, [video('BV1', { folders: ['22'] })], true, scope, 3000)
  assert.deepEqual(db.videos[0].folders, ['22'])
  assert.ok(db.vectors.model.has('BV1'))
  reconcile(db, all, [], true, scope, 4000)
  assert.equal(db.videos[0].status, 'trash')
  assert.deepEqual(db.videos[0].previousFolders, ['夹22'])
  assert.equal(db.tombstones.BV1, 4000)
  reconcile(db, all, [], true, scope, 4000 + 30 * 86400000)
  assert.equal(db.videos.length, 0)
  assert.equal(db.vectors.model.size, 0)
  reconcile(db, all, [video('BV1')], false, scope)
  assert.equal(db.videos.length, 0)
  reconcile(db, all, [video('BV1')], true, scope)
  assert.equal(db.videos[0].status, 'active')
  assert.equal(db.tombstones.BV1, undefined)
})

test('简介清洗后的文本不变则保留向量，正文有变化只缓存同账号同模型标题', () => {
  const db = snapshot(video('BV1'))
  const scope = new Set(['11'])
  reconcile(db, db.folders, [video('BV1', { intro: '旧简介\n商务合作：联系我' })], true, scope)
  assert.equal(db.vectors.model.size, 1)
  reconcile(db, db.folders, [video('BV1', { intro: '新简介' })], true, scope)
  assert.equal(db.vectors.model.size, 0)
  assert.deepEqual(reusableTitles.get('100:model:t'), Float32Array.of(1, 0))
})

test('空简介和失效占位不能覆盖历史资料，未变记录保持原更新时间', async () => {
  const db = snapshot(video('BV1'), video('BV2'))
  mockApi({ 11: 2 }, () => ({
    has_more: false,
    medias: [
      { ...entry('BV1'), intro: '' },
      {
        ...entry('BV2'),
        bv_id: 'BV2',
        bvid: undefined,
        title: '已失效视频',
        attr: 9,
        intro: '',
        cover: '灰图',
      },
    ],
  }))
  await scan(db, null, 'full', progress)
  assert.equal(db.videos[0].updatedAt, 1)
  assert.equal(db.videos[0].intro, '旧简介')
  assert.equal(db.videos[1].status, 'invalid')
  assert.equal(db.videos[1].title, '旧标题')
  assert.equal(db.videos[1].cover, '封面')
  assert.equal(db.vectors.model.size, 2)
})

test('增量指定位置未命中时按 BV 号补详情，不顺序翻页', async () => {
  const db = snapshot(video('BV1', { folders: ['22'] }))
  const requests: string[] = []
  mockApi({ 11: 0, 22: 3 }, (path, args) => {
    if (path.endsWith('/ids')) return [entry('BV1'), { type: 21 }, entry('BV2')]
    if (path.endsWith('/list')) {
      requests.push('页' + args.get('pn'))
      return { has_more: true, medias: [entry('BV1')] }
    }
    assert.equal(path, '/x/web-interface/view')
    requests.push(args.get('bvid')!)
    return { bvid: 'BV2', title: '新视频', desc: '新简介', owner: { name: '甲' }, pic: '封面', duration: 90 }
  })
  await scan(db, ['22'], 'increment', progress)
  assert.deepEqual(requests, ['页1', 'BV2'])
  assert.equal(db.videos.length, 2)
  const added = db.videos.find((v) => v.bvid === 'BV2')
  assert.equal(added?.title, '新视频')
  assert.equal(added?.intro, '新简介')
  assert.equal(added?.author, '甲')
  assert.deepEqual(added?.folders, ['22'])
})

test('4973 条含非视频的收藏并行取 5 批编号，乱序仍只读取第 125 页', async () => {
  const rows = Array.from({ length: 4973 }, (_, i) => entry('BV' + (i + 1)))
  rows[0].type = 21
  const added = rows[4960]
  const db = snapshot(...rows.filter((r) => r.type === 2 && r !== added).map((r) => video(r.bvid)))
  const vectors = new Map(db.vectors.model)
  const completed: number[] = []
  const pages: number[] = []
  mockApi({ 11: rows.length }, async (path, args) => {
    const pn = Number(args.get('pn'))
    if (path.endsWith('/ids')) {
      if (pn === 1) await delay(15)
      completed.push(pn)
      return rows.slice((pn - 1) * 1000, pn * 1000)
    }
    assert.ok(path.endsWith('/list'))
    assert.equal(args.get('ps'), '40')
    pages.push(pn)
    return { has_more: false, medias: rows.slice((pn - 1) * 40, pn * 40) }
  })
  const result = await scan(db, null, 'increment', progress)
  assert.equal(result.complete, true)
  assert.notEqual(completed[0], 1)
  assert.deepEqual(completed.sort(), [1, 2, 3, 4, 5])
  assert.deepEqual(pages, [125])
  assert.equal(db.videos.length, 4972)
  assert.ok(db.videos.every((v) => v.status === 'active'))
  assert.ok(db.videos.some((v) => v.bvid === added.bvid))
  for (const [bv, pair] of vectors) assert.equal(db.vectors.model.get(bv), pair)
})

test('增量核对小夹的等量替换，仅读取新视频资料，保留原视频向量', async () => {
  const db = snapshot(video('BV1'), video('BV2'))
  const same = db.vectors.model.get('BV1')
  const paths: string[] = []
  mockApi({ 11: 2 }, (path) => {
    paths.push(path)
    if (path.endsWith('/ids')) return [entry('BV3'), entry('BV1')]
    return { has_more: false, medias: [entry('BV3'), { ...entry('BV1'), title: '已改标题' }] }
  })
  const result = await scan(db, null, 'increment', progress)
  assert.equal(result.complete, true)
  assert.deepEqual(paths, ['/x/v3/fav/resource/ids', '/x/v3/fav/resource/list'])
  assert.equal(db.videos.find((v) => v.bvid === 'BV2')?.status, 'trash')
  assert.equal(db.videos.find((v) => v.bvid === 'BV3')?.status, 'active')
  assert.equal(db.vectors.model.get('BV1'), same)
  assert.equal(db.videos.find((v) => v.bvid === 'BV1')?.title, '旧标题')
})

test('增量识别两夹等量互换，不读取内容页，不影响向量和空夹', async () => {
  const db = snapshot(video('BV1'), video('BV2', { folders: ['22'] }))
  db.folders = [folder('11', 1), folder('22', 1), folder('33', 0)]
  const vectors = structuredClone(db.vectors)
  const requests: string[] = []
  mockApi({ 11: 1, 22: 1, 33: 0 }, (path, params) => {
    assert.ok(path.endsWith('/ids'))
    const id = params.get('media_id')!
    requests.push(id)
    return [entry(id === '11' ? 'BV2' : 'BV1')]
  })
  const result = await scan(db, null, 'increment', progress)
  assert.equal(result.complete, true)
  assert.deepEqual(requests, ['11', '22'])
  assert.deepEqual(
    db.videos.map((v) => [v.bvid, v.folders]),
    [
      ['BV1', ['22']],
      ['BV2', ['11']],
    ]
  )
  assert.deepEqual(db.vectors, vectors)
  assert.deepEqual(db.tombstones, {})
})

test('增量编号请求收到 HTTP 412 后停止派发，不重试、不回退分页、不改动原库', async () => {
  const db = snapshot(video('BV1'), video('BV2', { folders: ['22'] }))
  db.folders = [folder('11', 1), folder('22', 1)]
  const before = structuredClone(db)
  const requests: string[] = []
  const counts = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [String(11 + i), 1]))
  mockApi(counts, async (path, params) => {
    assert.ok(path.endsWith('/ids'))
    requests.push(params.get('media_id')!)
    if (requests.length === 1) return new Response('', { status: 412 })
    await delay(10)
    return [entry('BV1')]
  })
  await assert.rejects(scan(db, null, 'increment', progress), /412/)
  await delay(20)
  assert.ok(requests.length > 1 && requests.length <= 65)
  assert.equal(new Set(requests).size, requests.length)
  assert.deepEqual(db, before)
  const completed = new Set(requests.slice(1))
  let active = 0,
    peak = 0
  mockApi(counts, async (path, params) => {
    assert.ok(path.endsWith('/ids'))
    assert.ok(!completed.has(params.get('media_id')!))
    peak = Math.max(peak, ++active)
    await delay(5)
    active--
    return [entry('BV1')]
  })
  const result = await scan(db, null, 'increment', progress)
  assert.equal(result.complete, true)
  assert.equal(peak, 32)
  assert.equal(db.videos.find((v) => v.bvid === 'BV1')?.folders.length, 100)
})

test('增量中断只续查未完成的夹，清单缺项不翻页也不判定删除', async () => {
  const db = snapshot(video('BV1'), video('BV2', { folders: ['22'] }))
  const requests: string[] = []
  let fail = true
  mockApi({ 11: 1, 22: 2 }, async (path, params) => {
    const id = params.get('media_id')!
    requests.push(id + path.slice(path.lastIndexOf('/')))
    if (id === '11') return [entry('BV1')]
    if (fail) {
      await delay(5)
      return new Response('', { status: 429 })
    }
    return [entry('BV3')]
  })
  await assert.rejects(scan(db, null, 'increment', progress), /429/)
  fail = false
  const result = await scan(db, null, 'increment', progress)
  assert.equal(result.complete, false)
  assert.deepEqual(requests, ['11/ids', '22/ids', '22/ids'])
  assert.equal(db.videos.find((v) => v.bvid === 'BV2')?.status, 'active')
  assert.ok(db.vectors.model.has('BV2'))
})

test('跨批编号重复时即使总数吻合也不判定删除，不回退全夹分页', async () => {
  const db = snapshot(video('BV1001'))
  const rows = Array.from({ length: 1000 }, (_, i) => entry('BV' + (i + 1)))
  mockApi({ 11: 1001 }, (path, args) => {
    assert.ok(path.endsWith('/ids'))
    return args.get('pn') === '1' ? rows : [rows[0]]
  })
  const result = await scan(db, null, 'increment', progress)
  assert.equal(result.complete, false)
  assert.equal(db.videos.find((v) => v.bvid === 'BV1001')?.status, 'active')
  assert.ok(db.vectors.model.has('BV1001'))
})

test('全量续传限制旧断点并发，同时保留已降低的并发上限', async () => {
  const rows = Array.from({ length: 400 }, (_, i) => ({
    ...entry('BV' + i),
    intro: i < 80 ? '甲'.repeat(255) : '',
  }))
  for (const [pages, details, expected] of [
    [16, 64, [8, 32]],
    [4, 12, [4, 12]],
  ] as const) {
    const db = snapshot()
    const active = [0, 0]
    const peaks = [0, 0]
    mockApi({ 11: rows.length }, async (path, params) => {
      const stage = path.endsWith('/list') ? 0 : 1
      peaks[stage] = Math.max(peaks[stage], ++active[stage])
      await delay(2)
      active[stage]--
      if (stage === 1) return '甲'.repeat(256)
      const end = Number(params.get('pn')) * 40
      return { medias: rows.slice(end - 40, end), has_more: end < rows.length }
    })
    checkpoints.clear()
    await assert.rejects(
      scan(db, null, 'full', async () => {
        throw new Error('已暂停')
      }),
      /已暂停/
    )
    const saved = checkpoints.get('scan:100') as { limits: { pages: number; details: number } }
    Object.assign(saved.limits, { pages, details })
    assert.equal((await scan(db, null, 'full', progress)).complete, true)
    assert.deepEqual(peaks, expected)
    assert.equal(db.videos.length, rows.length)
  }
})

test('全量实际每页 10 条时按 has_more 读取，已选范围扩大时不跳过新夹', async () => {
  const db = snapshot(video('BV1'))
  const rows = Array.from({ length: 100 }, (_, i) => entry('BV' + (i + 2)))
  const pages: number[] = []
  mockApi({ 11: 1, 22: rows.length }, (path, params) => {
    if (path.endsWith('/ids')) return params.get('media_id') === '11' ? [entry('BV1')] : rows
    assert.equal(params.get('ps'), '40')
    if (params.get('media_id') === '11') return { has_more: false, medias: [entry('BV1')] }
    const pn = Number(params.get('pn'))
    pages.push(pn)
    return { has_more: pn < 10, medias: rows.slice((pn - 1) * 10, pn * 10) }
  })
  await scan(db, ['11'], 'increment', progress)
  assert.equal(pages.length, 0)
  const result = await scan(db, null, 'full', progress)
  assert.equal(result.complete, true)
  assert.deepEqual(
    pages.sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  )
  assert.equal(db.videos.length, 101)
})

test('全量核对只读取排除夹编号，区分取消、移到排除夹和未曾入库的视频', async () => {
  const db = snapshot(video('BV1'), video('BV2'))
  const requests: string[] = []
  mockApi({ 11: 0, 22: 2 }, (path, args) => {
    requests.push(path + '/' + args.get('media_id'))
    return [
      { type: 2, bv_id: 'BV1' },
      { type: 2, bvid: 'BV3' },
    ]
  })
  await scan(db, ['11'], 'full', progress)
  assert.deepEqual(requests, ['/x/v3/fav/resource/ids/22'])
  assert.deepEqual(
    db.videos.map((v) => [v.bvid, v.status, v.folders]),
    [
      ['BV1', 'active', ['22']],
      ['BV2', 'trash', []],
    ]
  )
})

test('排除夹编号不全、列表计数变化、分页重复时均不判定删除', async () => {
  for (const mode of ['缺编号', '漏页', '重复']) {
    const db = snapshot(video('BV1'))
    mockApi({ 11: mode === '缺编号' ? 0 : 2, 22: 2 }, (path) => {
      if (path.endsWith('/ids')) return [{ type: 2, bvid: 'BV2' }]
      return { has_more: false, medias: mode === '漏页' ? [entry('BV2')] : [entry('BV2'), entry('BV2')] }
    })
    const note = await scan(db, ['11'], 'full', progress)
    assert.match(note.message, /未判定删除/)
    assert.equal(db.videos.find((v) => v.bvid === 'BV1')?.status, 'active')
    checkpoints.clear()
  }
})

test('中途失败保留旧库与分页进度，重试从断点继续，不向其他账号写入', async () => {
  const db = snapshot(video('BV1'))
  const original = structuredClone(db)
  const pages: string[] = []
  let fail = true
  mockApi({ 11: 2 }, (_, args) => {
    const pn = args.get('pn')!
    pages.push(pn)
    if (pn === '2' && fail) return new Response('', { status: 429 })
    return { has_more: pn === '1', medias: [entry('BV' + pn)] }
  })
  await assert.rejects(scan(db, null, 'full', progress), /429/)
  assert.deepEqual(db, original)
  fail = false
  await scan(db, null, 'full', progress)
  assert.deepEqual(pages, ['1', '2', '2'])
  assert.equal(db.videos.length, 2)
  mockApi({ 11: 1 }, () => null, '200')
  await assert.rejects(scan(db, null, 'full', progress), /账号已切换/)
  assert.equal(db.videos.length, 2)
})

test('只补取疑似截断的简介，已补全正文可复用，详情 404 时保留旧全文', async () => {
  const prefix = '声'.repeat(255)
  assert.ok(maybeCut(prefix))
  assert.equal(maybeCut('短句……'), false)
  const old = '旧'.repeat(300)
  const db = snapshot(video('BV1', { intro: prefix + '全文' }), video('BV2', { intro: old }))
  const details: string[] = []
  mockApi({ 11: 3 }, (path, args) => {
    if (path.endsWith('/archive/desc')) {
      details.push(args.get('bvid')!)
      if (args.get('bvid') === 'BV2') return Response.json({ code: -404, message: '找不到视频' })
      return prefix + '完整内容'
    }
    assert.ok(path.endsWith('/list'))
    return { has_more: false, medias: ['BV1', 'BV2', 'BV3'].map((id) => ({ ...entry(id), intro: prefix })) }
  })
  const note = await scan(db, null, 'full', progress)
  assert.match(note.message, /1 条简介待补全/)
  assert.deepEqual(details.sort(), ['BV2', 'BV3'])
  assert.deepEqual(
    db.videos.map((v) => v.intro),
    [prefix + '全文', old, prefix + '完整内容']
  )
})

test('轻量简介接口未返回正文时才使用视频详情补全', async () => {
  const db = snapshot()
  const prefix = '甲'.repeat(255)
  const requests: string[] = []
  mockApi({ 11: 1 }, (path) => {
    requests.push(path)
    if (path.endsWith('/list')) return { has_more: false, medias: [{ ...entry('BV1'), intro: prefix }] }
    if (path.endsWith('/archive/desc')) return null
    return { bvid: 'BV1', desc: prefix + '尾部' }
  })
  await scan(db, null, 'full', progress)
  assert.deepEqual(requests, [
    '/x/v3/fav/resource/list',
    '/x/web-interface/archive/desc',
    '/x/web-interface/view',
  ])
  assert.equal(db.videos[0].intro, prefix + '尾部')
})
