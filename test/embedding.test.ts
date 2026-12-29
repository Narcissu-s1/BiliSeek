import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { blankProfile } from '../src/config.ts'
import { buildVectors, queryEmbedding, resetQueryFailures } from '../src/embedding.ts'
import type { Snapshot, Video } from '../src/types.ts'

const profile = { ...blankProfile, url: 'https://model.invalid/v1', model: 'demo', rpm: 600, batch: 2, concurrency: 3 }
const success = () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] })
const cache = new Map<string, unknown>()
const original = globalThis.indexedDB
globalThis.indexedDB = {
  open() {
    const db = {
      transaction() {
        const store = {
          get: (key: string) => ({ result: cache.get(key) }),
          put: (data: unknown, key: string) => cache.set(key, data),
        }
        const tx = { objectStore: () => store, oncomplete: () => {} }
        queueMicrotask(() => tx.oncomplete())
        return tx
      },
    }
    const req = { result: db, onsuccess: () => {} }
    queueMicrotask(() => req.onsuccess())
    return req
  },
} as unknown as IDBFactory
after(() => { globalThis.indexedDB = original })
beforeEach(() => {
  cache.clear()
  resetQueryFailures()
})

test('并发建库两次限流后，排队请求和重试按较晚时限加抖动恢复，仍遵守 RPM', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  t.mock.method(Math, 'random', () => 0.5)
  t.mock.method(crypto.subtle, 'digest', async (_name: string, bytes: Uint8Array) => bytes.buffer)
  const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const times: number[] = []
  t.mock.method(globalThis, 'fetch', async () => {
    const entry = pending[times.length]
    times.push(Date.now())
    return entry ? entry.promise : success()
  })
  const videos = ['甲', '乙', '丙'].map(title => ({ title, intro: '', bvid: title })) as Video[]
  const data: Snapshot = { uid: '1', videos, folders: [], vectors: {}, tombstones: {}, updatedAt: 0 }
  const task = buildVectors(data, 'demo', profile, videos, async () => {})
  await flush()
  t.mock.timers.tick(100)
  await flush()
  assert.deepEqual(times, [0, 100])
  for (const [index, seconds] of [3, 2].entries()) {
    pending[index].resolve(new Response(null, { status: 429, headers: { 'Retry-After': String(seconds) } }))
  }
  await flush()
  t.mock.timers.tick(100)
  await flush()
  t.mock.timers.tick(3024)
  await flush()
  assert.deepEqual(times, [0, 100])
  for (const elapsed of [1, 100, 100]) {
    t.mock.timers.tick(elapsed)
    await flush()
  }
  await task
  assert.deepEqual(times, [0, 100, 3225, 3325, 3425])
  assert.equal(data.vectors.demo.size, 3)
})

test('鉴权和欠费立即熔断，按账号和模型隔离，保留缓存，保存配置或冷却结束后恢复', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let status = 200
  const calls = t.mock.method(globalThis, 'fetch', async () => status === 200 ? success() : new Response(null, { status }))
  const query = (text: string) => queryEmbedding('1', 'a', profile, text, 2)
  const cached = await query('命中缓存')
  status = 401
  await assert.rejects(query('鉴权失败'), /401/)
  assert.deepEqual(await query('命中缓存'), cached)
  await assert.rejects(query('另一条'), /30 秒后/)
  assert.equal(calls.mock.callCount(), 2)
  status = 200
  await queryEmbedding('2', 'a', profile, '同模型不同账号', 2)
  await queryEmbedding('1', 'b', profile, '同账号不同模型', 2)
  resetQueryFailures()
  await query('重新保存')
  status = 402
  await assert.rejects(query('余额不足'), /402/)
  status = 200
  t.mock.timers.tick(29999)
  await assert.rejects(query('冷却中'), /1 秒后/)
  t.mock.timers.tick(1)
  await query('冷却结束')
  assert.equal(calls.mock.callCount(), 7)
})

test('向量查询限时四秒且不自动重试，连续网络错误后冷却，成功打断连续失败', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let calls = 0
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 4000)
    return new AbortController().signal
  })
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) return new Response(null, { status: 503 })
    if (calls === 3) throw new TypeError('连接断开')
    if (calls === 4) throw new DOMException('请求超时', 'TimeoutError')
    return success()
  })
  const query = (text: string) => queryEmbedding('1', 'a', profile, text, 2)
  await assert.rejects(query('服务异常'), /503/)
  await query('成功')
  await assert.rejects(query('失败一次'), /无法连接/)
  await assert.rejects(query('失败两次'), /请求超时/)
  await assert.rejects(query('冷却中'), /15 秒后/)
  assert.equal(calls, 4)
  t.mock.timers.tick(15000)
  await query('重新查询')
  assert.equal(calls, 5)
})
