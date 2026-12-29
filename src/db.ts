import type { Folder, Snapshot, VectorPair, Video } from './types.ts'

let opening: Promise<IDBDatabase> | undefined
function database() {
  return (opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('biliseek', 1)
    request.onupgradeneeded = () => {
      for (const table of ['meta', 'vectors', 'local', 'cache']) request.result.createObjectStore(table)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }))
}
function done(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('数据库事务已取消'))
  })
}
export async function get<T>(key: string, table = 'local'): Promise<T | undefined> {
  const tx = (await database()).transaction(table)
  const req = tx.objectStore(table).get(key)
  await done(tx)
  return req.result
}
export async function put(key: string, value: unknown, table = 'local') {
  const tx = (await database()).transaction(table, 'readwrite')
  if (value === undefined) tx.objectStore(table).delete(key)
  else tx.objectStore(table).put(value, key)
  await done(tx)
}

export function loadSnapshot(uid: string) {
  return readSnapshot(uid, true)
}

export function loadMetadata(uid: string) {
  return readSnapshot(uid, false)
}

async function readSnapshot(uid: string, withVectors: boolean): Promise<Snapshot> {
  const tx = (await database()).transaction(withVectors ? ['meta', 'vectors'] : 'meta')
  const m = tx.objectStore('meta').get(uid)
  const version = tx.objectStore('meta').get(['version', uid])
  const table = withVectors ? tx.objectStore('vectors') : undefined
  const range = table && IDBKeyRange.bound([uid], [uid, []])
  const rows = table?.getAll(range)
  const keys = table?.getAllKeys(range)
  await done(tx)
  const vectors: Snapshot['vectors'] = {}
  if (keys && rows) {
    for (const [i, key] of keys.result.entries()) {
      const [, model, bvid] = key as string[]
      ;(vectors[model] ??= new Map()).set(bvid, rows.result[i])
    }
  }
  return {
    ...(m.result ?? { uid, folders: [], videos: [], tombstones: {} }),
    updatedAt: version.result ?? m.result?.updatedAt ?? 0,
    vectors,
  }
}

// 同步只写收藏元数据。文本改变或记录过期时，在同一事务内按键移除对应向量。
export async function saveSync(data: Snapshot, removed: Set<string>) {
  const { vectors, ...meta } = data
  const { uid } = meta
  const tx = (await database()).transaction(removed.size ? ['meta', 'vectors'] : 'meta', 'readwrite')
  tx.objectStore('meta').put(meta, uid)
  tx.objectStore('meta').put(meta.updatedAt, ['version', uid])
  if (removed.size) {
    const table = tx.objectStore('vectors')
    const request = table.openKeyCursor(IDBKeyRange.bound([uid], [uid, []]))
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      const [, model] = cursor.key as string[]
      for (const bv of removed) table.delete([uid, model, bv])
      // 键按 [账号, 模型, BV 号] 排序。跳过当前模型的全部字符串编号，直接找下一个模型。
      cursor.continue([uid, model, []])
    }
  }
  await done(tx)
}

// 收藏关系被移除、原夹被改名或删除后，仍可展示归档时的名称。
export function folderNames(folders: Folder[], video: Video): string[] {
  return video.previousFolders ?? folders.filter((f) => video.folders.includes(f.id)).map((f) => f.title)
}

// 清理仅更新失效历史。向量、查询缓存和模型配置均不参与这个事务。
export async function archiveVideos(data: Snapshot, removed: Set<string>) {
  const { vectors, ...meta } = data
  const uid = data.uid
  const now = Date.now()
  meta.videos = data.videos.map((v) =>
    removed.has(v.bvid) && !v.archived && v.status !== 'trash'
      ? {
          ...v,
          status: 'invalid' as const,
          archived: true as const,
          previousFolders: folderNames(data.folders, v),
          updatedAt: now,
        }
      : v
  )
  if (!meta.videos.some((v, i) => v !== data.videos[i])) return
  meta.updatedAt = now
  const tx = (await database()).transaction('meta', 'readwrite')
  tx.objectStore('meta').put(meta, uid)
  tx.objectStore('meta').put(now, ['version', uid])
  await done(tx)
  Object.assign(data, meta)
}

// WebDAV 合并优先沿用本地向量对象。只写入合并产生的新对象和确实消失的键。
export async function saveMerged(before: Snapshot, data: Snapshot) {
  const { uid, vectors, ...rest } = data
  if (before.uid !== uid) throw new Error('合并账号不一致')
  const tx = (await database()).transaction(['meta', 'vectors'], 'readwrite')
  const table = tx.objectStore('vectors')
  for (const [model, items] of Object.entries(before.vectors)) {
    const next = vectors[model]
    for (const bv of items.keys()) if (!next?.has(bv)) table.delete([uid, model, bv])
  }
  for (const [model, items] of Object.entries(vectors)) {
    const previous = before.vectors[model]
    for (const [bv, pair] of items) {
      if (previous?.get(bv) !== pair) table.put(pair, [uid, model, bv])
    }
  }
  tx.objectStore('meta').put({ ...rest, uid }, uid)
  tx.objectStore('meta').put(data.updatedAt, ['version', uid])
  await done(tx)
}

export async function saveSnapshot(data: Snapshot) {
  const { uid, vectors, ...rest } = data
  const tx = (await database()).transaction(['meta', 'vectors'], 'readwrite')
  const table = tx.objectStore('vectors')
  table.delete(IDBKeyRange.bound([uid], [uid, []]))
  for (const [model, items] of Object.entries(vectors)) {
    for (const [bv, pair] of items) table.put(pair, [uid, model, bv])
  }
  tx.objectStore('meta').put({ ...rest, uid }, uid)
  tx.objectStore('meta').put(data.updatedAt, ['version', uid])
  await done(tx)
}

// 每次只提交本批向量，避免重复写整库。
export async function savePairs(data: Snapshot, model: string, pairs: Map<string, VectorPair>) {
  const tx = (await database()).transaction(['meta', 'vectors'], 'readwrite')
  for (const [bv, pair] of pairs) tx.objectStore('vectors').put(pair, [data.uid, model, bv])
  const now = Date.now()
  tx.objectStore('meta').put(now, ['version', data.uid])
  await done(tx)
  const target = (data.vectors[model] ??= new Map())
  for (const [bv, pair] of pairs) target.set(bv, pair)
  data.updatedAt = now
}
