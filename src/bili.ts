import type { Folder, Snapshot, Video } from './types.ts'
import { folderNames, get, put } from './db.ts'
import { cleanIntro } from './search.ts'

// 仅简介改变时旧组合向量必须失效，标题向量仍可供本次生成任务复用。
export const reusableTitles = new Map<string, Float32Array>()

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export const check = (ok: unknown, why: string) => {
  if (!ok) throw new Error(why)
}
export async function bili<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const url = new URL(path, 'https://api.bilibili.com')
  url.search = new URLSearchParams(params).toString()
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.timeout(18000),
  })
  check(res.ok, 'B 站请求失败 HTTP ' + res.status + '，请稍后重试')
  const result = await res.json()
  check(result.code === 0, 'B 站 ' + result.code + ' · ' + result.message)
  return result.data
}

export async function currentUser(): Promise<string> {
  const nav = await bili<{ isLogin: boolean; mid: number }>('/x/web-interface/nav')
  check(nav?.isLogin && nav.mid, '请先在 B 站登录')
  return String(nav.mid)
}
export async function folderList(uid: string) {
  const data = await bili<{ list?: { id: number; title: string; media_count: number }[]; count?: number }>(
    '/x/v3/fav/folder/created/list-all',
    { up_mid: uid }
  )
  check(data && (Array.isArray(data.list) || data.count === 0), '无法确认收藏夹列表')
  const list = data.list ?? []
  check(data.count == null || list.length === data.count, '收藏夹列表不完整')
  check(
    list.every(
      (f) =>
        /^\d+$/.test(String(f.id)) &&
        typeof f.title === 'string' &&
        Number.isSafeInteger(f.media_count) &&
        f.media_count >= 0
    ) && new Set(list.map((f) => String(f.id))).size === list.length,
    '收藏夹信息异常，请稍后重试'
  )
  return list.map((f) => ({ id: String(f.id), title: f.title, count: f.media_count }))
}

interface Item {
  id?: number
  bvid?: string
  bv_id?: string
  type: number
  title: string
  intro?: string
  cover?: string
  upper?: { name: string }
  attr: number
  duration?: number
  fav_time: number
}
interface Page {
  medias?: Item[]
  has_more: boolean
  info?: { id?: number; mid?: number; media_count?: number }
}
interface Scan {
  key: string
  started: number
  incomplete: boolean
  videos: Record<string, Video>
  ids: Record<string, string[] | null>
  pages: Record<string, { count: number; more: boolean }>
  details: Record<string, boolean>
  limits: Record<keyof typeof limits, number>
}
export function maybeCut(s: string) {
  // 收藏接口常在 255 个字符处直接截断。短文末尾的自然省略号不单独触发详情请求。
  const n = [...s].length
  return [100, 200, 250, 255, 300, 500].includes(n) || (n >= 96 && /(?:\.\.\.|…+)\s*$/.test(s))
}
function parseItem(item: Item, folder: string, old?: Video): Video {
  const bvid = (item.bvid || item.bv_id)!
  const invalid = Boolean(item.attr & 1) || /^(已失效视频|视频已失效|已删除视频)$/.test(item.title)
  const summary = item.intro?.trim() ? item.intro : ''
  const truncated = maybeCut(summary)
  const prefix = summary.replace(/(?:\.\.\.|…+)\s*$/, '')
  const cached =
    !!old && !old.introPending && old.intro.startsWith(prefix) && old.intro.length >= summary.length
  const useOld = !!old?.intro && (invalid || !summary || (truncated && cached))
  return {
    bvid,
    title: invalid && old?.title ? old.title : item.title || old?.title || bvid,
    intro: useOld ? old!.intro : summary,
    introPending: !invalid && (useOld ? !!old?.introPending : truncated),
    author: invalid && old?.author ? old.author : item.upper?.name || old?.author || '',
    cover: invalid && old?.cover ? old.cover : item.cover || old?.cover || '',
    duration: item.duration || old?.duration || 0,
    favTime: item.fav_time ? item.fav_time * 1000 : old?.favTime || 0,
    status: invalid ? 'invalid' : 'active',
    folders: [folder],
    updatedAt: Date.now(),
  }
}

function unchanged(a: Video, b: Video) {
  return (
    a.title === b.title &&
    a.intro === b.intro &&
    a.author === b.author &&
    a.cover === b.cover &&
    a.status === b.status &&
    a.archived === b.archived &&
    a.duration === b.duration &&
    a.favTime === b.favTime &&
    !!a.introPending === !!b.introPending &&
    a.folders.length === b.folders.length &&
    a.folders.every((id) => b.folders.includes(id))
  )
}

export function reconcile(
  data: Snapshot,
  folders: Folder[],
  incoming: Video[],
  full: boolean,
  scope: Set<string>,
  now = Date.now(),
  protectedIds = new Set<string>()
) {
  reusableTitles.clear()
  const old = new Map(data.videos.map((v) => [v.bvid, v]))
  const next = new Map(incoming.map((v) => [v.bvid, v]))
  const known = new Set(folders.map((f) => f.id))
  const covered = folders.every((f) => scope.has(f.id))
  const dead = { ...data.tombstones }
  const clean = new Set<string>()
  const merged: Video[] = []
  for (const [bv, prior] of old) {
    const item = next.get(bv)
    if (item) {
      if (prior.status === 'trash' && !full && item.favTime <= (dead[bv] || 0)) {
        merged.push(prior)
        next.delete(bv)
        continue
      }
      // 清理后接口短暂返回旧失效占位时仍保留历史，直到再次看到有效收藏。
      if (prior.archived && item.status === 'invalid') {
        item.archived = true
        item.previousFolders = folderNames(data.folders, prior)
      }
      const keep = prior.archived
        ? []
        : prior.folders.filter((id) => !full || (known.has(id) && !scope.has(id)))
      item.folders = [...new Set([...item.folders, ...keep])].sort()
      if (
        item.title !== prior.title ||
        (item.intro !== prior.intro && cleanIntro(item.intro) !== cleanIntro(prior.intro))
      )
        clean.add(bv)
      if (!full) item.favTime = Math.max(item.favTime, prior.favTime)
      if (unchanged(item, prior) && (!prior.archived || prior.previousFolders)) next.set(bv, prior)
      else item.updatedAt = now
    } else if (prior.status === 'trash') {
      if (now - (prior.deletedAt ?? now) < 30 * 86400000) merged.push(prior)
      else clean.add(bv)
    } else if (prior.archived || (full && covered && protectedIds.has(bv))) {
      // 站内清理不会启动本地 30 天删除倒计时。重新收藏后走上面的正常更新。
      const retained = prior.folders.filter((id) => !full || known.has(id))
      merged.push(
        prior.archived && prior.previousFolders && retained.length === prior.folders.length
          ? prior
          : {
              ...prior,
              status: 'invalid',
              archived: true,
              previousFolders: folderNames(data.folders, prior),
              folders: retained,
              updatedAt: now,
            }
      )
    } else if (full && covered) {
      dead[bv] = now
      merged.push({
        ...prior,
        status: 'trash',
        previousFolders: folderNames(data.folders, prior),
        folders: [],
        deletedAt: now,
        updatedAt: now,
      })
    } else {
      const retained = prior.folders.filter((id) => !full || (known.has(id) && !scope.has(id)))
      merged.push(
        retained.length === prior.folders.length ? prior : { ...prior, folders: retained, updatedAt: now }
      )
    }
  }
  for (const v of next.values()) {
    if (dead[v.bvid] && !full && v.favTime <= dead[v.bvid]) continue
    delete dead[v.bvid]
    merged.push(v)
  }
  if (!full) {
    for (const f of data.folders) if (!known.has(f.id)) folders.push(f)
  }
  merged.sort((a, b) => b.favTime - a.favTime || a.bvid.localeCompare(b.bvid))
  if (
    merged.length !== data.videos.length ||
    merged.some((v, i) => v !== data.videos[i]) ||
    JSON.stringify(folders) !== JSON.stringify(data.folders)
  )
    data.updatedAt = Math.max(now, data.updatedAt + 1)
  data.videos = merged
  data.folders = folders
  data.tombstones = dead
  for (const [model, map] of Object.entries(data.vectors)) {
    for (const bv of clean) {
      const pair = map.get(bv)
      if (pair && next.get(bv)?.title === old.get(bv)?.title)
        reusableTitles.set([data.uid, model, pair.titleHash].join(':'), pair.title)
      map.delete(bv)
    }
  }
  return clean
}

export type Progress = (message: string, current?: number, total?: number) => Promise<void>
export type SyncMode = 'increment' | 'full'

export const idSize = 1000
const pageSize = 40
const limits = { ids: 65, pages: 16, details: 64 }
const fullLimits = { ...limits, pages: 8, details: 32 }

export function readIds(id: string, pn: number) {
  return bili<Pick<Item, 'id' | 'type' | 'bvid' | 'bv_id'>[] | null>('/x/v3/fav/resource/ids', {
    media_id: id,
    pn: String(pn),
    platform: 'web',
  })
}

interface Block {
  f: Folder
  pn: number
}
function blocks(folders: Folder[], size: number) {
  return folders.flatMap((f) =>
    Array.from({ length: Math.ceil(f.count / size) }, (_, i) => ({ f, pn: i + 1 }))
  )
}
function keyOf({ f, pn }: Block) {
  return f.id + ':' + pn
}

// 非视频仍占一个位置，不能在计算目标页之前过滤。
function positions(rows: Awaited<ReturnType<typeof readIds>>) {
  if (!Array.isArray(rows)) return null
  const ids: string[] = []
  for (const row of rows) {
    if (!Number.isInteger(row?.type)) return null
    const bv = row.type === 2 ? row.bvid || row.bv_id : ''
    if (row.type === 2 && !/^BV[0-9a-z]+$/i.test(bv || '')) return null
    ids.push(bv || '')
  }
  return ids
}

async function readPage({ f, pn }: Block, uid: string) {
  const page = await bili<Page>('/x/v3/fav/resource/list', {
    media_id: f.id,
    ps: String(pageSize),
    pn: String(pn),
    platform: 'web',
    type: '0',
    order: 'mtime',
  })
  check(page && Array.isArray(page.medias), '收藏夹未返回内容，已保留原库')
  if (page.info?.id != null) check(String(page.info.id) === f.id, '返回的收藏夹编号不一致')
  if (page.info?.mid != null) check(String(page.info.mid) === uid, '返回的收藏夹所属账号不一致')
  return page
}

// 详情页可能隐藏部分视频，单条补取时仍按原 BV 号校验。
async function readVideo(bvid: string, folder: string, old?: Video) {
  try {
    const v = await bili<{
      bvid: string
      title: string
      desc: string
      owner?: { name: string }
      pic: string
      duration: number
    }>('/x/web-interface/view', { bvid })
    check(v?.bvid === bvid && !!v.title, '视频详情与编号不符')
    const item = parseItem(
      {
        bvid,
        type: 2,
        attr: 0,
        title: v.title,
        intro: v.desc,
        upper: v.owner,
        cover: v.pic,
        duration: v.duration,
        fav_time: 0,
      },
      folder,
      old
    )
    item.introPending = false
    return item
  } catch (e) {
    if (!/-404|-62002/.test(String(e))) throw e
    return parseItem({ bvid, type: 2, attr: 1, title: '已失效视频', duration: 0, fav_time: 0 }, folder, old)
  }
}

async function description(bvid: string) {
  try {
    const text = await bili<string>('/x/web-interface/archive/desc', { bvid })
    if (typeof text === 'string') return text
  } catch (e) {
    if (!/-400\b|HTTP 404\b/.test(String(e))) throw e
  }
  return (await bili<{ desc: string }>('/x/web-interface/view', { bvid }))?.desc
}

export async function scan(data: Snapshot, allowed: string[] | null, mode: SyncMode, progress: Progress) {
  const uid = data.uid
  const [account, folders] = await Promise.all([currentUser(), folderList(uid)])
  check(account === uid, '账号已切换，停止读取')
  const selected = folders.filter((f) => !allowed || allowed.includes(f.id))
  check(selected.length, '没有可读取的收藏夹，请重新选择范围')
  const scope = new Set(selected.map((f) => f.id))
  const old = new Map(data.videos.map((v) => [v.bvid, v]))
  const storageKey = 'scan:' + uid
  const key = JSON.stringify(['parallel-1', mode, data.updatedAt, folders, [...scope]])
  const prior = await get<Scan>(storageKey)
  const caps = mode === 'full' ? fullLimits : limits
  const s: Scan =
    prior?.key === key && Date.now() - prior.started < 6 * 3600000
      ? prior
      : {
          key,
          started: Date.now(),
          incomplete: false,
          videos: {},
          ids: {},
          pages: {},
          details: {},
          limits: { ...caps },
        }
  let saved = Date.now()

  // 每次请求完成后立即补位。出错后只等已发出的请求结束，再统一保存断点。
  async function run<T>(
    kind: keyof typeof limits,
    label: string,
    jobs: T[],
    read: (job: T) => Promise<void>
  ) {
    if (!jobs.length) return
    const total = jobs.length
    // 旧断点也受新版上限约束，保留此前遇到限流后已下调的并发数。
    const width = Math.min(caps[kind], s.limits[kind], total)
    let cursor = 0,
      done = 0,
      last = Date.now()
    let failure: unknown
    const report = () => progress(label + ' · ' + done + '/' + total + ' · 最多 ' + width + ' 并发', done, total)
    await report()
    async function worker() {
      while (!failure && cursor < jobs.length) {
        try {
          await read(jobs[cursor++])
          done++
          const now = Date.now()
          if (!failure && (done === total || now - last >= 200)) {
            last = now
            await report()
          }
          if (!failure && now - saved >= 3000) {
            saved = now
            await put(storageKey, s)
          }
        } catch (e) {
          failure ??= e
        }
      }
    }
    await Promise.all(Array.from({ length: width }, worker))
    if (failure) {
      if (/HTTP (412|429)\b|B 站 -(412|352|509)\b/.test(String(failure))) {
        s.limits[kind] = Math.max(1, Math.floor(width / 2))
        throw new Error(
          (failure as Error).message + ' · 已停止，继续任务时本阶段最多 ' + s.limits[kind] + ' 并发'
        )
      }
      throw failure
    }
  }

  async function memberships(groups: Folder[], label: string) {
    const parts = blocks(groups, idSize)
    await run(
      'ids',
      label,
      parts.filter((b) => !(keyOf(b) in s.ids)),
      async (b) => {
        s.ids[keyOf(b)] = positions(await readIds(b.f.id, b.pn))
      }
    )
    const found = new Map<string, Block[]>()
    for (const f of groups) {
      const ids = blocks([f], idSize).flatMap((b) => s.ids[keyOf(b)] ?? [])
      const videos = ids.filter(Boolean)
      if (ids.length !== f.count || new Set(videos).size !== videos.length) {
        s.incomplete = true
        continue
      }
      ids.forEach((bv, i) => {
        if (!bv) return
        const block = { f, pn: Math.floor(i / pageSize) + 1 }
        const matches = found.get(bv)
        if (matches) matches.push(block)
        else found.set(bv, [block])
      })
    }
    return found
  }

  async function pages(jobs: Block[], wanted?: Set<string>) {
    await run(
      'pages',
      wanted
        ? '按位置补取 ' + wanted.size + ' 条视频资料'
        : (data.videos.length ? '全量核对' : '首次建库') + ' · 读取收藏内容',
      jobs.filter((b) => !s.pages[keyOf(b)]),
      async (b) => {
        const { f } = b
        const page = await readPage(b, uid)
        const rows = page.medias!
        if (!wanted) check(rows.length, '收藏夹返回空页，已保留原库。请稍后重试')
        if (page.info?.media_count != null && page.info.media_count !== f.count) s.incomplete = true
        for (const entry of rows) {
          if (entry.type !== 2) {
            if (!Number.isInteger(entry.type)) s.incomplete = true
            continue
          }
          const bv = entry.bvid || entry.bv_id
          if (!bv || !/^BV[0-9a-z]+$/i.test(bv)) {
            s.incomplete = true
            continue
          }
          if (wanted && (!wanted.has(bv) || s.videos[bv])) continue
          const seen = s.videos[bv]
          const item = parseItem(entry, f.id, seen || old.get(bv))
          if (seen) {
            if (seen.folders.includes(f.id)) s.incomplete = true
            item.folders = [...new Set([...seen.folders, f.id])].sort()
            item.favTime = Math.max(item.favTime, seen.favTime)
          }
          s.videos[bv] = item
        }
        s.pages[keyOf(b)] = { count: rows.length, more: page.has_more }
      }
    )
  }

  try {
    if (mode === 'increment') {
      const places = await memberships(selected, '并行核对收藏编号')
      const wanted = new Set<string>()
      const targets = new Map<string, Block>()
      for (const [bv, locations] of places) {
        const previous = old.get(bv)
        if (s.videos[bv] || (previous && !previous.archived && previous.status !== 'trash')) continue
        wanted.add(bv)
        const b = locations.find((loc) => targets.has(keyOf(loc))) ?? locations[0]
        targets.set(keyOf(b), b)
      }
      // 同一页的新增合并为一次读取，直接跳到目标位置，不遍历中间页。
      await pages([...targets.values()], wanted)
      const missing = [...wanted].filter((bv) => !s.videos[bv])
      await run('details', '补取位置变化的视频', missing, async (bv) => {
        s.videos[bv] = await readVideo(bv, places.get(bv)![0].f.id, old.get(bv))
      })
      for (const [bv, locations] of places) {
        const video = s.videos[bv] ?? { ...old.get(bv)! }
        video.folders = locations.map((loc) => loc.f.id)
        s.videos[bv] = video
      }
    } else {
      // 正常情况全部直接寻址。若服务端缩小了每页条数，根据实际返回继续补齐。
      await pages(blocks(selected, pageSize))
      for (const f of selected) {
        if (!f.count) continue
        let count = 0
        for (let pn = 1; ; pn++) {
          const block = { f, pn }
          if (!s.pages[keyOf(block)]) await pages([block])
          const part = s.pages[keyOf(block)]
          count += part.count
          if (!part.more || count >= f.count) {
            if (part.more || count !== f.count || pn < Math.ceil(f.count / pageSize)) s.incomplete = true
            break
          }
        }
      }
    }

    const pending = Object.values(s.videos).filter((v) => v.introPending && !s.details[v.bvid])
    await run('details', '补全简介', pending, async (item) => {
      try {
        const text = await description(item.bvid)
        if (text && text.length >= item.intro.length) {
          item.intro = text
          item.introPending = false
        }
      } catch (e) {
        if (!/-404|-62002/.test(String(e))) throw e
      }
      if (item.introPending) {
        const previous = old.get(item.bvid)
        if (previous && !previous.introPending && previous.intro.length > item.intro.length)
          item.intro = previous.intro
      }
      s.details[item.bvid] = true
    })

    // 只有已收录的视频从所选范围消失时，才读未选夹的编号来区分移夹和取消。
    const excluded = folders.filter((f) => !scope.has(f.id))
    const excludedIds = new Set(excluded.map((f) => f.id))
    const onlyExcluded = (v: Video) => v.folders.length > 0 && v.folders.every((id) => excludedIds.has(id))
    if (
      !s.incomplete &&
      excluded.length &&
      data.videos.some((v) => v.status !== 'trash' && !v.archived && !onlyExcluded(v) && !s.videos[v.bvid])
    ) {
      const outside = await memberships(excluded, '核对未选夹的视频归属')
      if (!s.incomplete) {
        for (const f of excluded) scope.add(f.id)
        for (const v of old.values()) {
          const ids = outside.get(v.bvid)?.map((b) => b.f.id)
          const item = s.videos[v.bvid]
          if (item && ids) item.folders = [...new Set([...item.folders, ...ids])]
          else if (!item && !v.archived && v.status !== 'trash' && (ids || onlyExcluded(v)))
            s.videos[v.bvid] = { ...v, folders: ids ?? v.folders }
        }
      }
    }
    await progress('复核收藏夹和账号')
    const [latest, verified] = await Promise.all([s.incomplete ? null : folderList(uid), currentUser()])
    check(verified === uid, '账号已切换，停止写入')
    if (latest) s.incomplete = JSON.stringify(folders) !== JSON.stringify(latest)
  } catch (error) {
    await put(storageKey, s)
    throw error
  }
  const incoming = Object.values(s.videos)
  const failed = incoming.filter((v) => v.introPending).length
  const guarded = await get<string[]>('cleanGuard:' + uid)
  const removed = reconcile(data, folders, incoming, !s.incomplete, scope, Date.now(), new Set(guarded))
  let added = 0,
    moved = 0,
    cancelled = 0
  for (const v of data.videos) {
    const before = old.get(v.bvid)
    if (v === before || v.archived) continue
    if (v.status === 'trash') cancelled++
    else if (!before || before.status === 'trash' || before.archived) added++
    else if (
      v.folders.length !== before.folders.length ||
      v.folders.some((id) => !before.folders.includes(id))
    )
      moved++
  }
  const message = [
    mode === 'increment'
      ? '核对编号 ' + selected.filter((f) => f.count).length + ' 夹'
      : '全量核对 ' + selected.length + ' 夹',
    mode === 'increment' ? '编号请求 ' + Object.keys(s.ids).length + ' 次' : '',
    '读取内容 ' + Object.keys(s.pages).length + ' 页',
    '新增 ' + added + ' 条',
    '归属变化 ' + moved + ' 条',
    '转入回收站 ' + cancelled + ' 条',
    s.incomplete ? '数量变化或清单不完整，未判定删除' : '',
    failed ? failed + ' 条简介待补全' : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return { message, removed, complete: !s.incomplete }
}
