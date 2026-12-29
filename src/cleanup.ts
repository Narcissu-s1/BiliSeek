import { check, currentUser, folderList, idSize, readIds, wait } from './bili.ts'
import { archiveVideos, folderNames, get, put, saveSync } from './db.ts'
import { settings } from './config.ts'
import type { CleanReply, DeleteRequest, Folder, Snapshot, Video } from './types.ts'

interface Plan {
  uid: string
  expires: number
  token: string
  folders: Folder[]
  skipped: string[]
}

export type CleanupKind = 'clean' | 'delete'
const planKey = 'cleanPreview'
let running = '',
  stopping = false
let taskKind: CleanupKind = 'clean'
let progress: { message: string; current?: number; total?: number } = { message: '' }

export function cleaning() {
  return !!running
}

export function cleanProgress(uid: string) {
  return running === uid ? { busy: true, kind: taskKind, ...progress } : { busy: false, message: '' }
}

function report(uid: string, message: string, current?: number, total?: number) {
  progress = { message, current, total }
  const event = { type: 'cleanupProgress', uid, kind: taskKind, busy: running === uid, ...progress }
  void chrome.runtime.sendMessage(event).catch(() => {})
}

export async function cancelClean(uid: string, kind: CleanupKind = running === uid ? taskKind : 'clean') {
  if (running === uid && kind === taskKind) stopping = true
  if (kind === 'clean') await chrome.storage.session.remove(planKey)
  return { ok: true }
}

async function preview(data: Snapshot) {
  const { uid } = data
  await chrome.storage.session.remove(planKey)
  const all = await folderList(uid)
  const counts = new Map<string, number>()
  for (const video of data.videos) {
    if (video.status !== 'invalid' || video.archived) continue
    for (const id of video.folders) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const folders = all.filter((f) => f.count > 0)
  const skipped = all.filter((f) => !f.count).map((f) => f.title + '（空夹）')
  const token = crypto.randomUUID()
  check(!stopping, '已取消预览')
  if (folders.length) {
    const plan: Plan = { uid, token, folders, skipped, expires: Date.now() + 300000 }
    await chrome.storage.session.set({ [planKey]: plan })
  }
  return { token, skipped, folders: folders.map((f) => ({ ...f, count: counts.get(f.id) ?? 0 })) }
}

// 全局清理只核对成员，批量取消收藏使用站内清单返回的稿件编号。
async function members(id: string, count: number) {
  const parts = await Promise.all(
    Array.from({ length: Math.ceil(count / idSize) }, (_, i) => readIds(id, i + 1))
  )
  const rows = parts.flatMap(part => part ?? [])
  const ids = new Map<string, number | undefined>()
  let complete = parts.every(Array.isArray)
  for (const row of rows) {
    if (row.type !== 2) {
      if (!Number.isInteger(row.type)) complete = false
      continue
    }
    const bv = row.bvid || row.bv_id
    if (!bv || !/^BV[0-9a-z]+$/i.test(bv) || ids.has(bv)) complete = false
    else ids.set(bv, row.id)
  }
  return { ids, complete, count: rows.length }
}

async function ready(tabId: number, uid: string) {
  const reply = await chrome.tabs
    .sendMessage(tabId, { type: 'cleanPageReady', uid }, { frameId: 0 })
    .catch(() => undefined)
  return reply?.ready === true
}

async function closeTemporaryPage(tabId: number, url: string) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (tab && !tab.active && !tab.pinned && !tab.pendingUrl && tab.url === url)
    await chrome.tabs.remove(tabId).catch(() => undefined)
}

// 只有无副作用的就绪检查会轮询。清理消息每夹只发送一次。
async function withCollectionPage<T>(uid: string, work: (tabId: number) => Promise<T>) {
  const url = 'https://space.bilibili.com/' + uid + '/favlist'
  const tabs = await chrome.tabs.query({ url: url + '*' })
  for (const tab of tabs) {
    if (tab.id != null && !tab.discarded && !tab.incognito && (await ready(tab.id, uid))) return work(tab.id)
  }
  check(!stopping, '已停止，未提交清理请求')
  report(uid, '正在打开本人的 B 站收藏页')
  const tab = await chrome.tabs.create({ url, active: false })
  if (tab.id == null) throw new Error('无法打开收藏页，未提交清理请求')
  try {
    for (let attempt = 0; attempt < 60; attempt++) {
      check(!stopping, '已停止，未提交清理请求')
      if (await ready(tab.id, uid)) return await work(tab.id)
      await wait(300)
    }
    throw new Error('收藏页未就绪，未提交清理请求。请在 B 站打开本人的收藏页并确认登录')
  } finally {
    await closeTemporaryPage(tab.id, url)
  }
}

async function execute(data: Snapshot, token: string) {
  const { uid } = data
  const plan = (await chrome.storage.session.get(planKey))[planKey] as Plan | undefined
  if (!plan || plan.uid !== uid || plan.token !== token || Date.now() >= plan.expires)
    throw new Error('预览已失效，请重新预览')
  await chrome.storage.session.remove(planKey)
  const latest = new Map((await folderList(uid)).map((f) => [f.id, f]))
  return withCollectionPage(uid, (tabId) => cleanFolders(data, plan, latest, tabId))
}

async function cleanFolders(data: Snapshot, plan: Plan, latest: Map<string, Folder>, tabId: number) {
  const { uid } = data
  const done: string[] = [],
    failed: string[] = [],
    skipped = [...plan.skipped]
  const key = 'cleanGuard:' + uid
  const guarded = new Set(await get<string[]>(key))
  const known = new Map(
    data.videos.filter((v) => v.status !== 'trash' && !v.archived).map((v) => [v.bvid, v])
  )
  let halted = false
  let resetScan = false
  for (const [i, f] of plan.folders.entries()) {
    if (halted || stopping) {
      skipped.push(f.title + (stopping ? '（已停止）' : '（前一夹异常）'))
      continue
    }
    const live = latest.get(f.id)
    if (!live || !live.count || live.title !== f.title) {
      skipped.push(f.title + '（已删除、改名或清空）')
      continue
    }
    const total = plan.folders.length
    report(uid, '正在清理「' + f.title + '」 · 已处理 ' + i + ' / ' + total, i, total)
    try {
      if (i) await wait(1250)
      const before = known.size ? await members(f.id, live.count) : undefined
      const candidates = new Set<string>()
      if (before) {
        for (const bv of before.ids.keys()) if (known.has(bv)) candidates.add(bv)
        for (const [bv, v] of known) {
          if (
            v.folders.includes(f.id) &&
            (v.status === 'invalid' || !before.complete || before.count !== live.count)
          )
            candidates.add(bv)
        }
      }
      // 请求已发送但浏览器中断时，下次完整核对也能保护消失的记录。绝不自动重发清理。
      await put(key, [...new Set([...guarded, ...candidates])])
      if (stopping) {
        await put(key, [...guarded])
        skipped.push(f.title + '（已停止）')
        continue
      }
      const reply: CleanReply | undefined = await chrome.tabs
        .sendMessage(tabId, { type: 'cleanPageSubmit', uid, folderId: f.id }, { frameId: 0 })
        .catch(() => undefined)
      const rejected = reply && ('error' in reply ? reply.rejected : reply.code !== 0)
      if (rejected) await put(key, [...guarded])
      else if (!resetScan) {
        await put('scan:' + uid, undefined)
        resetScan = true
      }
      if (!reply) throw new Error('收藏页已关闭或连接中断，请在 B 站核对结果')
      if ('error' in reply) throw new Error(reply.error)
      if (reply.code !== 0) throw new Error('B 站清理失败，错误码 ' + reply.code)
      if (candidates.size) {
        await wait(650)
        const after = await members(f.id, live.count)
        const removed = new Set<string>()
        for (const bv of candidates) {
          const invalid = known.get(bv)?.status === 'invalid'
          if (!after.ids.has(bv) && (before?.ids.has(bv) || invalid)) removed.add(bv)
          else if (invalid || !after.ids.has(bv)) guarded.add(bv)
          else guarded.delete(bv)
        }
        if (removed.size) {
          const fresh = (await folderList(uid)).find((folder) => folder.id === f.id)
          check((await currentUser()) === uid, '账号已切换')
          if (fresh && fresh.count === after.count && (after.complete || !fresh.count)) {
            await archiveVideos(data, removed)
          } else {
            for (const bv of removed) guarded.add(bv)
          }
        }
      }
      await put(key, [...guarded])
      done.push(f.title)
    } catch (e) {
      failed.push(f.title + '（' + (e instanceof Error ? e.message : String(e)) + '）')
      halted = true
    }
  }
  return { done, failed, skipped }
}

async function deleteFavorites(data: Snapshot, request: DeleteRequest, tabId: number) {
  const { uid } = data
  const { allowed } = await settings(uid)
  const folders = await folderList(uid)
  const videos = new Map(data.videos.map(v => [v.bvid, v]))
  const removed: { folderId: string; bvids: string[] }[] = []
  const total = request.groups.reduce((sum, group) => sum + new Set(group.bvids).size, 0)
  let done = 0
  try {
    for (const { folderId, title, bvids } of request.groups) {
      const folder = folders.find(f => f.id === folderId)
      if (!folder || folder.title !== title || (allowed && !allowed.includes(folderId)))
        throw new Error('收藏夹范围已变化，请重新同步')
      const label = '正在从「' + folder.title + '」取消收藏'
      report(uid, label + ' · ' + done + ' / ' + total, done, total)
      const { ids } = await members(folderId, folder.count)
      const targets = [...new Set(bvids)].map(bv => {
        const video = videos.get(bv)
        const aid = ids.get(bv)
        if (video?.status !== 'active' || !video.folders.includes(folderId))
          throw new Error('本地收藏已变化，请重新搜索')
        if (!aid || !Number.isSafeInteger(aid) || aid < 1)
          throw new Error('收藏信息已变化，请同步后重新选择')
        return { bv, aid }
      })
      for (let i = 0; i < targets.length; i += 20) {
        check(!stopping, '已停止')
        const batch = targets.slice(i, i + 20)
        const resources = batch.map(item => item.aid + ':2').join(',')
        const reply: CleanReply | undefined = await chrome.tabs
          .sendMessage(tabId, { type: 'deletePageSubmit', uid, folderId, resources }, { frameId: 0 })
          .catch(() => undefined)
        if (!reply) throw new Error('收藏页连接中断，请在 B 站核对结果')
        if ('error' in reply) throw new Error(reply.error)
        if (reply.code !== 0) throw new Error('B 站拒绝删除，错误码 ' + reply.code)
        const idsRemoved = new Set(batch.map(item => item.bv))
        const now = Math.max(Date.now(), data.updatedAt + 1)
        const tombstones = { ...data.tombstones }
        const updated = data.videos.map((v): Video => {
          if (!idsRemoved.has(v.bvid)) return v
          const remaining = v.folders.filter(id => id !== folderId)
          if (remaining.length) return { ...v, folders: remaining, updatedAt: now }
          tombstones[v.bvid] = now
          return {
            ...v,
            previousFolders: folderNames(data.folders, videos.get(v.bvid)!),
            folders: [],
            status: 'trash',
            deletedAt: now,
            updatedAt: now,
          }
        })
        folder.count -= batch.length
        const next = {
          ...data,
          videos: updated,
          tombstones,
          updatedAt: now,
          folders: data.folders.map(f => f.id === folderId ? { ...folder } : f),
        }
        await saveSync(next, new Set()).catch(() => {
          throw new Error('本批已在 B 站取消收藏，本地保存失败，请重新同步')
        })
        Object.assign(data, next)
        removed.push({ folderId, bvids: [...idsRemoved] })
        done += batch.length
        report(uid, label + ' · ' + done + ' / ' + total, done, total)
      }
    }
    return { removed, message: '已取消 ' + done + ' 条收藏（按收藏夹计）' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { removed, message: '已更新 ' + done + ' 条收藏，后续已停止。' + reason }
  }
}

export async function runClean(
  uid: string,
  action: string | undefined | { request: DeleteRequest; tabId: number },
  load: () => Promise<Snapshot>
) {
  check(!running, '已有清理任务在运行')
  running = uid
  taskKind = typeof action === 'object' ? 'delete' : 'clean'
  stopping = false
  report(uid, '正在核对 B 站账号和收藏夹')
  try {
    check((await currentUser()) === uid, '账号发生变化，请刷新设置页')
    const data = await load()
    if (typeof action === 'object') return await deleteFavorites(data, action.request, action.tabId)
    return action === undefined ? await preview(data) : await execute(data, action)
  } finally {
    running = ''
    report(uid, '')
  }
}
