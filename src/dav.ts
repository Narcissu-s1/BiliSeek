import { digest, encodeBackup, readBackup } from './backup-format.ts'
import { base } from './config.ts'
import type { DavConfig, Folder, Snapshot, Video } from './types.ts'

const utf8 = new TextEncoder()
const parts = 32
const headPattern = /^batch-([0-9a-f]{32})-(\d+)-([0-9a-f]{64})\.json$/

interface Head {
  uid: string
  version: 1
  device: string
  sequence: number
  seen: Record<string, number>
  updatedAt: number
  folders: Folder[]
  blocks: (string | null)[]
}

function connection(config: DavConfig, uid?: string) {
  const root = base(config.url) + (uid ? '/BiliSeek-' + uid + '/' : '/')
  const headers = new Headers()
  if (config.username || config.password) {
    const credentials = utf8.encode(config.username + ':' + config.password)
    headers.set('Authorization', 'Basic ' + btoa(String.fromCharCode(...credentials)))
  }
  return async function request(method: string, path = '', body?: Uint8Array<ArrayBuffer>) {
    const requestHeaders = new Headers(headers)
    if (method === 'PROPFIND') requestHeaders.set('Depth', uid ? '1' : '0')
    if (method === 'PUT') {
      requestHeaders.set('If-None-Match', '*')
      requestHeaders.set('Content-Type', path.endsWith('.zip') ? 'application/zip' : 'application/json')
    }
    const response = await fetch(root + path, {
      method,
      body,
      headers: requestHeaders,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
    })
    if (
      !response.ok &&
      !(method === 'MKCOL' && response.status === 405) &&
      !(method === 'PUT' && response.status === 412)
    ) {
      throw new Error('WebDAV ' + method + ' 失败，HTTP ' + response.status)
    }
    return response
  }
}

async function readDirectory(request: ReturnType<typeof connection>) {
  const xml = await (await request('PROPFIND')).text()
  if (!/<(?:[\w.-]+:)?multistatus\b/i.test(xml)) throw new Error('WebDAV 未返回目录列表')
  return xml
}

// 探测配置的集合本身，不创建账号目录，也不枚举其中的文件。
export async function testDav(config: DavConfig) {
  const xml = await readDirectory(connection(config))
  if (!/<(?:[\w.-]+:)?collection\b/i.test(xml)) throw new Error('请确认 WebDAV 地址指向可访问的目录')
}

// PROPFIND 只用于发现本扩展生成的 ASCII 文件名，不跟随服务器提供的外部链接。
async function listHeads(request: ReturnType<typeof connection>, uid: string) {
  const xml = await readDirectory(request)
  const latest = new Map<string, { sequence: number; name: string; hash: string }>()
  for (const match of xml.matchAll(/<(?:[\w.-]+:)?href\b[^>]*>([^<]+)<\//gi)) {
    const name = match[1].trim().split('/').pop()!
    const id = name.match(headPattern)
    if (!id) continue
    const [, device, counter, hash] = id
    const sequence = Number(counter)
    if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error('WebDAV 版本号无效')
    const prior = latest.get(device)
    if (prior?.sequence === sequence && prior.hash !== hash)
      throw new Error('同一设备存在冲突版本，请检查设备编号')
    if (!prior || prior.sequence < sequence) latest.set(device, { sequence, name, hash })
  }
  const heads: Head[] = []
  for (const [device, file] of latest) {
    const bytes = new Uint8Array(await (await request('GET', file.name)).arrayBuffer())
    if ((await digest(bytes)) !== file.hash) throw new Error('WebDAV 批次清单损坏')
    const h: Head = JSON.parse(new TextDecoder().decode(bytes))
    if (
      h.uid !== uid ||
      h.device !== device ||
      h.sequence !== file.sequence ||
      h.version !== 1 ||
      !Array.isArray(h.blocks) ||
      h.blocks.length !== parts ||
      !h.blocks.every((block) => block === null || /^[a-f0-9]{64}$/.test(block)) ||
      !Number.isFinite(h.updatedAt) ||
      !Array.isArray(h.folders) ||
      !h.seen ||
      !h.folders.every(
        (f) => typeof f.id === 'string' && typeof f.title === 'string' && Number.isFinite(f.count)
      )
    ) {
      throw new Error('WebDAV 清单格式或账号不匹配')
    }
    heads.push(h)
  }
  return heads
}

function bucket(bvid: string) {
  let hash = 0
  for (const char of bvid) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return hash % parts
}

function split(data: Snapshot) {
  const result = Array.from({ length: parts }, (): Snapshot => ({
    uid: data.uid,
    videos: [],
    folders: [],
    vectors: {},
    tombstones: {},
    updatedAt: 0,
  }))
  for (const row of data.videos) result[bucket(row.bvid)].videos.push(row)
  for (const [bv, time] of Object.entries(data.tombstones)) result[bucket(bv)].tombstones[bv] = time
  for (const [model, vectors] of Object.entries(data.vectors)) {
    for (const [bv, pair] of vectors) {
      const part = result[bucket(bv)]
      ;(part.vectors[model] ??= new Map()).set(bv, pair)
    }
  }
  return result
}

async function pack(part: Snapshot) {
  if (!part.videos.length && !Object.keys(part.tombstones).length) return null
  // 标题和计数存放在清单。收藏夹单纯改名时无需重传所有向量。
  const ids = new Set(part.videos.flatMap((v) => v.folders))
  part.folders = [...ids].sort().map((id) => ({ id, title: '', count: 0 }))
  const bytes = await encodeBackup(part)
  return { bytes, hash: await digest(bytes) }
}

function combine(a: Snapshot, b: Snapshot, conflicts: Set<string>): Snapshot {
  const merged: Snapshot = { uid: a.uid, videos: [], folders: [], vectors: {}, tombstones: {}, updatedAt: 0 }
  const byId = (s: Snapshot) => new Map(s.videos.map((v) => [v.bvid, v]))
  const left = byId(a),
    right = byId(b)
  const ids = new Set([
    ...left.keys(),
    ...right.keys(),
    ...Object.keys(a.tombstones),
    ...Object.keys(b.tombstones),
  ])
  const models = new Set([...Object.keys(a.vectors), ...Object.keys(b.vectors)])
  for (const bv of ids) {
    const deleted = Math.max(a.tombstones[bv] ?? 0, b.tombstones[bv] ?? 0)
    const candidates = [left.get(bv), right.get(bv)].filter((v): v is Video => !!v)
    // 其他设备可能在收到清理记录前已把同一视频判为取消收藏。
    const active = candidates.filter((v) => v.archived || (v.status !== 'trash' && v.favTime > deleted))
    let keep: Video | undefined
    if (deleted && !active.length) {
      merged.tombstones[bv] = deleted
      if (candidates.some((v) => v.status !== 'trash')) conflicts.add(bv)
      if (Date.now() - deleted < 30 * 86400000) keep = candidates.find((v) => v.deletedAt === deleted)
    } else {
      const valid = deleted ? active : candidates
      valid.sort((x, y) => y.updatedAt - x.updatedAt || JSON.stringify(y).localeCompare(JSON.stringify(x)))
      keep = valid[0]
      if (
        keep &&
        valid.length > 1 &&
        keep.updatedAt === valid[1].updatedAt &&
        keep.folders.join() !== valid[1].folders.join()
      ) {
        conflicts.add(bv)
        keep = { ...keep, folders: [...new Set(valid.flatMap((v) => v.folders))].sort() }
      }
    }
    if (!keep) continue
    merged.videos.push(keep)
    // 只复用与获胜版本输入相同的向量。不同文本的旧向量不能带到新版本。
    for (const model of models) {
      for (const [data, item] of [
        [a, left.get(bv)],
        [b, right.get(bv)],
      ] as const) {
        if (!item || item.title !== keep.title || item.intro !== keep.intro) continue
        const pair = data.vectors[model]?.get(bv)
        if (pair) {
          ;(merged.vectors[model] ??= new Map()).set(bv, pair)
          break
        }
      }
    }
  }
  return merged
}

export async function syncDav(
  data: Snapshot,
  config: DavConfig,
  device: string,
  onConflict?: (count: number) => void,
  onProgress?: (current: number, total: number) => void
): Promise<Snapshot> {
  const uid = data.uid
  if (!/^\d+$/.test(uid) || !device) throw new Error('缺少 UID 或本机编号')
  const own = (await digest(utf8.encode(device))).slice(0, 32)
  const request = connection(config, uid)
  await request('MKCOL')
  const heads = await listHeads(request, uid)
  // 每个清单都引用全部有效块，已被新清单纳入的旧版本不再重复合并。
  const pending = heads.filter(
    (h) => !heads.some((other) => other.device !== h.device && other.seen[h.device] >= h.sequence)
  )
  if (heads.length && !pending.length) throw new Error('WebDAV 设备版本存在循环引用')
  const seen = Object.fromEntries(heads.map((h) => [h.device, h.sequence]))
  const sequence = (seen[own] ?? 0) + 1
  const conflicts = new Set<string>()
  const folders = new Map<string, Folder>()
  for (const source of [...pending, data].sort((a, b) => a.updatedAt - b.updatedAt)) {
    for (const { id, title, count } of source.folders) folders.set(id, { id, title, count })
  }
  const output: Snapshot = {
    uid,
    folders: [...folders.values()].sort((a, b) => a.id.localeCompare(b.id)),
    updatedAt: Math.max(data.updatedAt, ...pending.map((h) => h.updatedAt)),
    videos: [],
    vectors: {},
    tombstones: {},
  }
  const blocks: Head['blocks'] = []
  const local = split(data)
  onProgress?.(0, parts)
  for (let index = 0; index < parts; index++) {
    let merged = local[index]
    let packed = await pack(merged)
    const remote = new Set(pending.map((h) => h.blocks[index]).filter((hash) => hash !== null))
    for (const hash of remote) {
      if (hash === packed?.hash) continue
      const bytes = new Uint8Array(await (await request('GET', hash + '.zip')).arrayBuffer())
      if ((await digest(bytes)) !== hash) throw new Error('WebDAV 数据分片损坏，已保留本地索引')
      const next = await readBackup(new Blob([bytes]), uid)
      if (next.videos.some((v) => bucket(v.bvid) !== index)) throw new Error('WebDAV 分片编号不匹配')
      merged = combine(merged, next, conflicts)
      packed = await pack(merged)
    }
    if (packed && !remote.has(packed.hash)) await request('PUT', packed.hash + '.zip', packed.bytes)
    blocks.push(packed?.hash ?? null)
    output.videos.push(...merged.videos)
    Object.assign(output.tombstones, merged.tombstones)
    for (const [model, rows] of Object.entries(merged.vectors)) {
      const target = (output.vectors[model] ??= new Map())
      for (const [bv, pair] of rows) target.set(bv, pair)
    }
    onProgress?.(index + 1, parts)
  }
  if (output.videos.some((v) => v.folders.some((id) => !folders.has(id))))
    throw new Error('WebDAV 收藏夹引用缺失')
  output.videos.sort((a, b) => b.favTime - a.favTime || a.bvid.localeCompare(b.bvid))
  const unchanged =
    pending.length === 1 &&
    pending[0].blocks.every((hash, i) => hash === blocks[i]) &&
    JSON.stringify(pending[0].folders) === JSON.stringify(output.folders)
  if (!unchanged) {
    const head: Head = {
      uid,
      version: 1,
      device: own,
      sequence,
      seen,
      updatedAt: output.updatedAt,
      folders: output.folders,
      blocks,
    }
    const bytes = utf8.encode(JSON.stringify(head))
    // 最后发布不可变清单。中途失败时，其他设备仍只读取上一个完整版本。
    await request('PUT', 'batch-' + own + '-' + sequence + '-' + (await digest(bytes)) + '.json', bytes)
  }
  onConflict?.(conflicts.size)
  return output
}
