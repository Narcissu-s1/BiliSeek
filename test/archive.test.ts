import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exportBackup, makeBackup, readBackup, saveBackup } from '../src/archive.ts'
import type { Snapshot } from '../src/types.ts'

const model = 'b'.repeat(64)
function fixture(): Snapshot {
  const video = {
    bvid: 'BV1abc',
    title: '深度学习',
    intro: '图像识别',
    cover: '',
    author: '数据',
    duration: 41,
    status: 'active' as const,
    folders: ['123'],
    updatedAt: 10,
    favTime: 9,
  }
  const pair = {
    title: Float32Array.of(1, 0),
    combined: Float32Array.of(0, -1),
    titleHash: 'abc',
    combinedHash: 'def',
  }
  return {
    uid: '120',
    folders: [{ id: '123', title: '学习', count: 2 }],
    videos: [video, { ...video, bvid: 'BV2def', status: 'invalid' }],
    vectors: {
      [model]: new Map([
        [video.bvid, pair],
        ['BV2def', pair],
      ]),
    },
    tombstones: { BV3xyz: 2 },
    updatedAt: 11,
  }
}

test('ZIP 完整恢复，独立向量缓冲区，导出排除密钥和运行态', async () => {
  const input = fixture()
  const copy = structuredClone(input)
  Object.assign(input, { key: 'TOP-SECRET', login: 'TOP-SECRET', jobs: ['TOP-SECRET'] })
  Object.assign(input.videos[0], { debug: 'TOP-SECRET' })
  const file = await makeBackup(input)
  assert.equal((await file.text()).includes('TOP-SECRET'), false)
  const output = await readBackup(file, '120')
  assert.deepEqual(output, copy)
  assert.equal(output.vectors[model].get('BV2def')!.combined.buffer.byteLength, 8)
  await assert.rejects(readBackup(file, '121'), /UID/)
})

test('站内失效清理标记随旧格式 ZIP 往返，两路向量原样保留', async () => {
  const input = fixture()
  input.videos[1].archived = true
  input.videos[1].previousFolders = ['学习', '原收藏夹']
  assert.deepEqual(await readBackup(await makeBackup(input), input.uid), input)
})

test('拒绝损坏文件、孤立向量、非有限数和缺失收藏夹', async () => {
  const input = fixture()
  const bytes = new Uint8Array(await (await makeBackup(input)).arrayBuffer())
  const pos = Buffer.from(bytes).indexOf('深度学习')
  assert.ok(pos > 0)
  bytes[pos] ^= 1
  await assert.rejects(readBackup(new Blob([bytes]), '120'), /损坏/)
  await assert.rejects(readBackup(new Blob([bytes.slice(0, 30)]), '120'))
  const pair = input.vectors[model].get('BV1abc')!
  input.vectors[model].set('BVbad', pair)
  await assert.rejects(makeBackup(input), /归属/)
  input.vectors[model].delete('BVbad')
  pair.title[0] = Number.NaN
  await assert.rejects(makeBackup(input), /无效数值/)
  input.folders = []
  await assert.rejects(makeBackup(input), /未知收藏夹/)
})

test('并发手动导出依次使用离屏文档，下载中断后释放资源且不参与轮转', async (t) => {
  const original = globalThis.chrome
  t.after(() => Object.assign(globalThis, { chrome: original }))
  const events: string[] = []
  const runtime = {
    ContextType: { OFFSCREEN_DOCUMENT: 'offscreen' },
    getURL: (path: string) => path,
    getContexts: async () => [],
    sendMessage: async ({ target, type, uid, url }) => {
      assert.equal(target, 'offscreen')
      events.push(type)
      if (type === 'backup-url') return { url: 'blob:' + uid, size: 123 }
      assert.equal(url, 'blob:120')
    },
  }
  const offscreen = {
    Reason: { BLOBS: 'BLOBS' },
    createDocument: async () => { events.push('open') },
    closeDocument: async () => { events.push('close') },
  }
  let count = 0
  const downloads = {
    download: async ({ filename, url }) => {
      assert.match(filename, /^BiliSeek-120-\d+\.zip$/)
      assert.equal(url, 'blob:120')
      return ++count
    },
    search: async ({ id }) => [
      { state: id === 1 ? 'interrupted' : 'complete', filename: '下载目录/备份.zip', fileSize: 123 },
    ],
  }
  Object.assign(globalThis, { chrome: { runtime, offscreen, downloads } })
  const first = exportBackup('120')
  const second = exportBackup('120')
  await assert.rejects(first, /中断/)
  assert.equal(await second, '下载目录/备份.zip')
  const lifecycle = ['open', 'backup-url', 'backup-revoke', 'close']
  assert.deepEqual(events, [...lifecycle, ...lifecycle])
})

test('默认下载目录只清理当前账号、路径和扩展来源均可确认的备份', async () => {
  const source = fixture()
  const key = 'backups:120:root'
  const local = { [key]: [], 'backups:120:downloads': [{ id: 99 }] }
  const removed: number[] = []
  const files = new Map()
  const downloads = {
    download: async ({ filename, saveAs }) => {
      assert.match(filename, /^biliseek-auto-120-\d+-[a-f0-9]+\.zip$/)
      assert.equal(saveAs, false)
      const id = files.size + 1
      files.set(id, {
        id, filename: 'C:\\Downloads\\' + filename, state: 'complete',
        fileSize: 123, exists: true, byExtensionId: 'test',
      })
      return id
    },
    search: async ({ id }) => [files.get(id)],
    removeFile: async (id: number) => removed.push(id),
  }
  const runtime = {
    id: 'test', getContexts: async () => [{}], getURL: (path: string) => path,
    ContextType: { OFFSCREEN_DOCUMENT: 'offscreen' },
    sendMessage: async () => ({ url: 'blob:test', size: 123 }),
  }
  const storage = { get: async () => structuredClone(local), set: async (value) => Object.assign(local, value) }
  Object.assign(globalThis, { chrome: { runtime, downloads, storage: { local: storage } } })
  for (let i = 0; i < 4; i++) await saveBackup(source)
  assert.deepEqual(removed, [1])
  files.get(2).byExtensionId = 'other'
  files.get(3).filename = files.get(3).filename.replace('Downloads', 'Other')
  assert.match(await saveBackup(source), /跳过清理/)
  assert.match(await saveBackup(source), /跳过清理/)
  assert.deepEqual(removed, [1])
  assert.equal(local[key].length, 3)
  assert.deepEqual(local['backups:120:downloads'], [{ id: 99 }])
})
