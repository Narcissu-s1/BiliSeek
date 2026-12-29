import { unzipSync, zipSync } from 'fflate'
import type { Snapshot, Video, VectorPair } from './types.ts'

const utf8 = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const maxBytes = 1024 ** 3
const modelId = /^[a-f0-9]{64}$/i
const bvId = /^BV[0-9a-z]+$/i
const validNumber = (n: number) => Number.isFinite(n) && n >= 0
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

export async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('')
}

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error('索引包校验失败：' + detail)
}

// 显式选择字段，运行时附加的配置、登录态或任务信息不会进入备份。
function videoFields(video: Video) {
  const { bvid, title, intro, cover, author, duration, status, updatedAt, deletedAt, favTime, introPending } =
    video
  return {
    bvid,
    title,
    intro,
    cover,
    author,
    duration,
    status,
    updatedAt,
    favTime,
    ...(deletedAt == null ? {} : { deletedAt }),
    ...(introPending == null ? {} : { introPending }),
    ...(video.archived ? { archived: true as const } : {}),
    ...(video.previousFolders == null ? {} : { previousFolders: video.previousFolders }),
  }
}

function validate(data: Snapshot) {
  check(/^\d+$/.test(data.uid) && validNumber(data.updatedAt), '用户或时间字段无效')
  const folders = new Set<string>()
  for (const f of data.folders) {
    check(
      typeof f.id === 'string' &&
        f.id.length &&
        !folders.has(f.id) &&
        typeof f.title === 'string' &&
        validNumber(f.count),
      '收藏夹信息重复或无效'
    )
    folders.add(f.id)
  }
  const keys = new Set<string>()
  for (const v of data.videos) {
    check(typeof v.bvid === 'string' && bvId.test(v.bvid) && !keys.has(v.bvid), '视频编号重复或无效')
    check(
      [v.title, v.intro, v.cover, v.author].every((s) => typeof s === 'string') &&
        [v.duration, v.updatedAt, v.favTime].every(validNumber) &&
        (v.deletedAt == null || validNumber(v.deletedAt)) &&
        (v.introPending == null || typeof v.introPending === 'boolean') &&
        (v.archived == null || (v.archived === true && v.status === 'invalid')) &&
        (v.previousFolders == null ||
          (Array.isArray(v.previousFolders) && v.previousFolders.every((title) => typeof title === 'string'))) &&
        ['active', 'invalid', 'trash'].includes(v.status),
      '视频字段无效'
    )
    check(Array.isArray(v.folders) && v.folders.every((id) => folders.has(id)), '收藏关系引用了未知收藏夹')
    keys.add(v.bvid)
  }
  for (const [bv, at] of Object.entries(data.tombstones)) {
    check(bvId.test(bv) && validNumber(at), '删除记录无效')
  }
  for (const [model, rows] of Object.entries(data.vectors)) {
    check(modelId.test(model), '模型标识无效')
    let dim = 0
    for (const [bv, pair] of rows) {
      dim ||= pair.title.length
      check(
        keys.has(bv) && dim > 0 && dim <= 65536 && pair.title.length === dim && pair.combined.length === dim,
        '向量维度或归属异常'
      )
      check(
        [pair.titleHash, pair.combinedHash].every((h) => typeof h === 'string' && h.length > 0),
        '缺少文本指纹'
      )
      for (const vector of [pair.title, pair.combined]) {
        let norm = 0
        for (const value of vector) norm += value * value
        check(Number.isFinite(norm) && norm > 0, '向量包含无效数值')
      }
    }
  }
}

interface ModelIndex {
  id: string
  dimension: number
  rows: [string, string, string][]
}
interface Manifest {
  format: string
  version: number
  uid: string
  updatedAt: number
  models: ModelIndex[]
  files: Record<string, string>
}

function jsonLines(rows: unknown[]) {
  return utf8.encode(rows.map((row) => JSON.stringify(row)).join('\n'))
}

function parseLines(bytes: Uint8Array) {
  return bytes.length
    ? decoder
        .decode(bytes)
        .split('\n')
        .map((line) => JSON.parse(line))
    : []
}

export async function encodeBackup(data: Snapshot): Promise<Uint8Array<ArrayBuffer>> {
  validate(data)
  check(littleEndian, '只支持小端平台')
  const manifest: Manifest = {
    format: 'BiliSeek',
    version: 1,
    uid: data.uid,
    updatedAt: data.updatedAt,
    models: [],
    files: {},
  }
  const videos = [...data.videos].sort((a, b) => (a.bvid < b.bvid ? -1 : 1))
  const folders = data.folders.map(({ id, title, count }) => ({ id, title, count }))
  const files: Record<string, Uint8Array> = {
    'folders.json': utf8.encode(JSON.stringify(folders)),
    'videos.jsonl': jsonLines(videos.map(videoFields)),
    'memberships.jsonl': jsonLines(videos.map((v) => [v.bvid, [...v.folders].sort()])),
    'tombstones.json': utf8.encode(JSON.stringify(Object.entries(data.tombstones).sort())),
  }
  for (const id of Object.keys(data.vectors).sort()) {
    const entries = data.vectors[id]
    if (!entries.size) continue
    const dimension = entries.values().next().value!.title.length
    const matrix = new Float32Array(entries.size * 2 * dimension)
    const rows: ModelIndex['rows'] = []
    for (const bv of [...entries.keys()].sort()) {
      const pair = entries.get(bv)!
      const offset = 2 * rows.length * dimension
      matrix.set(pair.title, offset)
      matrix.set(pair.combined, offset + dimension)
      rows.push([bv, pair.titleHash, pair.combinedHash])
    }
    files[id + '.f32'] = new Uint8Array(matrix.buffer)
    manifest.models.push({ id, dimension, rows })
  }
  for (const [name, bytes] of Object.entries(files)) manifest.files[name] = await digest(bytes)
  files['manifest.json'] = utf8.encode(JSON.stringify(manifest))
  files['manifest.sha256'] = utf8.encode(await digest(files['manifest.json']))
  // 固定 ZIP 元数据，保证相同的分片能直接按内容哈希在设备间复用。
  const packed = zipSync(files, { level: 0, mtime: new Date(2000, 0, 1) })
  check(packed.length <= maxBytes, '备份超过 1 GiB，请先移除不再使用的模型索引')
  return packed as Uint8Array<ArrayBuffer>
}

export async function makeBackup(data: Snapshot): Promise<Blob> {
  return new Blob([await encodeBackup(data)], { type: 'application/zip' })
}

export async function readBackup(blob: Blob, uid: string): Promise<Snapshot> {
  check(blob.size > 0 && blob.size <= maxBytes, '文件为空或超过 1 GiB')
  check(littleEndian, '只支持小端平台')
  const names = new Set<string>()
  let bytes = 0
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()), {
    filter(entry) {
      bytes += entry.size
      check(
        entry.compression === 0 && entry.size === entry.originalSize && bytes <= blob.size,
        '不支持的压缩方式或文件尺寸异常'
      )
      check(
        /^(manifest\.json|manifest\.sha256|folders\.json|tombstones\.json|videos\.jsonl|memberships\.jsonl|[a-f0-9]{64}\.f32)$/i.test(
          entry.name
        ) && !names.has(entry.name),
        '文件名异常或重复'
      )
      names.add(entry.name)
      return true
    },
  })
  check(
    files['manifest.json'] &&
      files['manifest.sha256'] &&
      (await digest(files['manifest.json'])) === decoder.decode(files['manifest.sha256']),
    '清单损坏'
  )
  const manifest: Manifest = JSON.parse(decoder.decode(files['manifest.json']))
  check(manifest.format === 'BiliSeek' && manifest.version === 1, '版本不支持')
  check(manifest.uid === uid, '备份与当前 UID 不一致')
  const required = [
    'folders.json',
    'videos.jsonl',
    'memberships.jsonl',
    'tombstones.json',
    ...manifest.models.map((m) => m.id + '.f32'),
  ]
  check(names.size === required.length + 2, '文件数异常')
  for (const name of required) {
    check(files[name] && manifest.files[name] === (await digest(files[name])), name + ' 缺失或损坏')
  }
  const folders = JSON.parse(decoder.decode(files['folders.json'])).map(
    ({ id, title, count }: Snapshot['folders'][number]) => ({ id, title, count })
  )
  const memberships = parseLines(files['memberships.jsonl'])
  const videos = parseLines(files['videos.jsonl']).map((v: Video, index) => {
    check(memberships[index]?.[0] === v.bvid, '收藏关系与视频不一致')
    return { ...videoFields(v), folders: memberships[index][1] }
  })
  check(memberships.length === videos.length, '收藏关系行数有误')
  const tombstones = Object.fromEntries(JSON.parse(decoder.decode(files['tombstones.json'])))
  const vectors: Snapshot['vectors'] = {}
  for (const { id, dimension, rows } of manifest.models) {
    const file = files[id + '.f32']
    check(
      modelId.test(id) &&
        !vectors[id] &&
        Number.isSafeInteger(dimension) &&
        dimension > 0 &&
        file.length === rows.length * dimension * 8,
      '模型数据长度或标识有误'
    )
    const matrix = new Float32Array(file.buffer, file.byteOffset, file.length / 4)
    const pairs = new Map<string, VectorPair>()
    for (const [bvid, titleHash, combinedHash] of rows) {
      check(!pairs.has(bvid), '向量行重复')
      const start = 2 * pairs.size * dimension
      // 每条向量单独写入 IndexedDB，避免视图把整张底层矩阵重复序列化。
      const title = matrix.slice(start, start + dimension)
      const combined = matrix.slice(start + dimension, start + 2 * dimension)
      pairs.set(bvid, { title, combined, titleHash, combinedHash })
    }
    vectors[id] = pairs
  }
  const result = { uid, folders, videos, vectors, tombstones, updatedAt: manifest.updatedAt }
  validate(result)
  return result
}
