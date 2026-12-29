import { check, currentUser, folderList, scan, type SyncMode } from './bili.ts'
import { cancelClean, cleaning, cleanProgress, runClean, type CleanupKind } from './cleanup.ts'
import { get, put, loadMetadata, loadSnapshot, saveSnapshot, saveSync, saveMerged } from './db.ts'
import { settings, saveSettings, profile, type Settings } from './config.ts'
import { SearchEngine, queryText } from './search.ts'
import { buildVectors, estimate, queryEmbedding, resetQueryFailures } from './embedding.ts'
import { exportBackup, saveBackup, syncDav, readBackup } from './archive.ts'
import type { Snapshot, PageMessage, SearchRequest, Video } from './types.ts'

const day = 86400000
const err = (e: unknown) => (e instanceof Error ? e.message : String(e))
type Action = SyncMode | 'build' | 'backup' | 'dav' | 'import' | 'delete' | 'verify'
function isSync(action: Action): action is SyncMode {
  return action === 'full' || action === 'increment'
}
type Job = {
  action: Action
  state: 'running' | 'paused' | 'failed' | 'done'
  message: string
  current?: number
  total?: number
  started: number
  model: string
}
let cache: Snapshot | undefined, engine: SearchEngine | undefined
let activeJob: { uid: string; job: Job } | undefined,
  pause = false
let account = '',
  verified = 0
let loading: Promise<Snapshot> | undefined
let loadingUid = ''
async function user(force = false) {
  if (!force && account && Date.now() - verified < 30000) return account
  let uid = ''
  try {
    uid = await currentUser()
  } catch (e) {
    // 只有离线时允许沿用本轮已验证的账号。明确退出登录时绝不复用。
    if (account && e instanceof TypeError && Date.now() - verified < 300000) return account
    account = ''
    cache = undefined
    engine = undefined
    throw e
  }
  if (uid !== account) {
    cache = undefined
    engine = undefined
  }
  verified = Date.now()
  return (account = uid)
}
async function snapshot(uid: string) {
  if (cache?.uid === uid) return cache
  if (loadingUid !== uid || !loading) {
    loadingUid = uid
    loading = loadSnapshot(uid)
  }
  const task = loading
  try {
    const data = await task
    if (uid === account && loading === task) cache = data
    return data
  } finally {
    if (loading === task) loading = undefined
  }
}
function enabled(s: Settings, v: Video) {
  return (
    v.status === 'trash' ||
    (!s.allowed && v.archived) ||
    v.folders.some((f) => !s.allowed || s.allowed.includes(f))
  )
}
function scoped(d: Snapshot, s: Settings): Snapshot {
  const videos = d.videos.filter((v) => enabled(s, v))
  const keep = new Set(videos.map((v) => v.bvid))
  const permitted = (id: string) => !s.allowed || s.allowed.includes(id)
  return {
    ...d,
    folders: d.folders.filter((f) => permitted(f.id)),
    videos: videos.map((v) => {
      const copy = { ...v, folders: v.folders.filter(permitted) }
      // 历史夹名不再关联可校验的编号，限定同步范围时只在本机保留。
      if (s.allowed) delete copy.previousFolders
      return copy
    }),
    vectors: Object.fromEntries(
      Object.entries(d.vectors).map(([id, rows]) => [id, new Map([...rows].filter(([bv]) => keep.has(bv)))])
    ),
  }
}
function waiting(d: Snapshot, s: Settings) {
  const rows = d.vectors[s.selected]
  return d.videos.filter((v) => enabled(s, v) && v.status === 'active' && !rows?.has(v.bvid))
}
async function readInfo(data: Snapshot, s: Settings) {
  const visible = data.videos.filter((v) => v.status === 'active' && enabled(s, v))
  const id = s.active || s.selected
  const p = id ? await profile(s, id) : undefined
  return {
    uid: data.uid,
    folders: data.folders.filter((f) => !s.allowed || s.allowed.includes(f.id)),
    count: visible.length,
    ready: p ? visible.filter((v) => data.vectors[id]?.has(v.bvid)).length : 0,
    model: p?.model || '',
    debug: s.debug,
  }
}
async function openLibrary() {
  const base = chrome.runtime.getURL('options.html')
  const url = base + '#library'
  const tabs = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] })
  const page = tabs.find((tab) => tab.frameId === 0 && tab.documentUrl?.split('#')[0] === base)
  if (page) {
    await chrome.tabs.update(page.tabId, { url: page.documentUrl === url ? undefined : url, active: true })
    await chrome.windows.update(page.windowId, { focused: true })
  } else await chrome.tabs.create({ url })
}
async function page(m: PageMessage, tabId?: number) {
  if (m.type === 'account') return { uid: await user(true) }
  if (m.type === 'options') {
    if (m.section === 'library') await openLibrary()
    else await chrome.runtime.openOptionsPage()
    return { ok: true }
  }
  if (m.type === 'deleteFavorites') {
    if (tabId == null || !/^\d+$/.test(m.uid)) throw new Error('请在本人的收藏页操作')
    check(!activeJob, '请等待索引任务结束或暂停后再删除')
    try {
      const result = await runClean(m.uid, { request: m, tabId }, () => snapshot(m.uid))
      const [d, s] = await Promise.all([snapshot(m.uid), settings(m.uid)])
      return { ...result, info: await readInfo(d, s) }
    } finally {
      engine = undefined
    }
  }
  const uid = await user(m.type === 'info')
  const [d, s] = await Promise.all([snapshot(uid), settings(uid)])
  if (m.type === 'info') {
    check(account === uid, '账号已切换')
    engine ??= new SearchEngine(d.videos.filter((v) => enabled(s, v)))
    return readInfo(d, s)
  }
  check(m.uid === uid, '账号已切换，请刷新页面')
  const r: SearchRequest = {
    ...m.request,
    limit: Math.min(s.debug ? 500 : 30, m.request.limit),
    debug: s.debug && m.request.debug,
  }
  check(r.text.length <= 2048, '搜索词请控制在 2048 字符内')
  const text = queryText(r.text)
  const id = s.active || s.selected
  const map = d.vectors[id]
  let vector: Float32Array | undefined,
    notice = ''
  if (text && r.mode !== 'keyword') {
    try {
      const p = await profile(s, id)
      if (!p || !map?.size) throw new Error('尚无可用的语义索引')
      vector = await queryEmbedding(uid, id, p, text, map.values().next().value!.title.length)
    } catch (e) {
      notice = err(e) + ' · 当前显示关键词结果'
    }
  }
  check(account === uid, '账号已切换')
  engine ??= new SearchEngine(d.videos.filter((v) => enabled(s, v)))
  return { ...engine.search(r, vector, map), notice }
}

async function status(uid: string) {
  const [d, s] = await Promise.all([snapshot(uid), settings(uid)])
  const indexes = Object.entries(d.vectors).map(([id, map]) => {
    let bytes = 0
    for (const pair of map.values())
      bytes += pair.title.byteLength + (pair.title === pair.combined ? 0 : pair.combined.byteLength)
    return { id, bytes, size: map.size, dim: map.values().next().value?.title.length }
  })
  const job = await get<Job>('job:' + uid)
  return {
    ...(await readInfo(d, s)),
    folders: d.folders,
    indexes,
    job,
    estimate: estimate(waiting(d, s)),
    invalid: d.videos.filter((v) => enabled(s, v) && v.status === 'invalid').length,
    trash: d.videos.filter((v) => v.status === 'trash').length,
    full: await get('full:' + uid),
    verify: await get('verify:' + uid),
    backup: await get('backup:' + uid),
    dav: await get('dav:' + uid),
  }
}

async function remote(d: Snapshot, s: Settings, onProgress: (current: number, total: number) => void) {
  check(s.davOn && s.dav.url, '请先启用 WebDAV 并保存设置')
  let device = await get<string>('device')
  if (!device) {
    device = crypto.randomUUID()
    await put('device', device)
  }
  let conflicts = 0
  const merged = await syncDav(
    scoped(d, s),
    s.dav,
    device,
    (n) => {
      conflicts = n
    },
    onProgress
  )
  // 保留仅存在于本机被排除范围中的数据。
  if (s.allowed) {
    const known = new Set(merged.folders.map((f) => f.id))
    for (const f of d.folders) if (!known.has(f.id)) merged.folders.push(f)
    const remoteVideos = new Map(merged.videos.map((v) => [v.bvid, v]))
    for (const v of d.videos) {
      const copy = remoteVideos.get(v.bvid)
      if (copy && (copy.status === 'trash' || copy.archived) && v.previousFolders)
        copy.previousFolders = v.previousFolders
      if (copy && copy.status !== 'trash') {
        copy.folders = [...new Set([...copy.folders, ...v.folders.filter((id) => !s.allowed!.includes(id))])]
      }
    }
    const included = new Set(merged.videos.map((v) => v.bvid))
    for (const v of d.videos)
      if (!enabled(s, v) && !included.has(v.bvid) && !merged.tombstones[v.bvid]) {
        merged.videos.push(v)
        for (const [id, rows] of Object.entries(d.vectors)) {
          const pair = rows.get(v.bvid)
          if (pair) (merged.vectors[id] ??= new Map()).set(v.bvid, pair)
        }
      }
  }
  await saveMerged(d, merged)
  await put('dav:' + d.uid, Date.now())
  return { data: merged, note: conflicts ? ' · ' + conflicts + ' 项冲突待核对' : '' }
}

async function start(uid: string, action: Action, model = '', resume = false) {
  // 兼容升级前暂停的编号核对任务。
  if (action === 'verify') action = 'increment'
  check(!activeJob && !cleaning(), '已有任务在运行')
  const job: Job = { action, model, state: 'running', started: Date.now(), message: '准备中' }
  activeJob = { uid, job }
  pause = false
  const key = 'job:' + uid
  let lastSaved = 0
  const publish = () => {
    void chrome.runtime
      .sendMessage({ type: 'taskProgress', uid, job, busy: job.state === 'running' })
      .catch(() => {})
  }
  const report = (message: string, current?: number, total?: number) => {
    if (job.message === message && job.current === current && job.total === total) return
    Object.assign(job, { message, current, total })
    publish()
  }
  const progress = async (message: string, current?: number, total?: number) => {
    if (pause) throw new Error('已暂停')
    check((await user()) === uid, '账号已切换')
    report(message, current, total)
    // 细粒度进度通过消息发送，任务恢复只依赖任务类型、模型和独立的扫描断点。
    if (Date.now() - lastSaved >= 1000) {
      lastSaved = Date.now()
      await put(key, job)
    }
  }
  const davProgress = (current: number, total: number) =>
    report('合并 WebDAV 分片 · ' + current + ' / ' + total, current, total)
  try {
    await progress('正在准备任务')
    if (isSync(action) || action === 'build') {
      await chrome.alarms.create('resume:' + uid, { periodInMinutes: 1 })
    }
    const s = await settings(uid)
    let d: Snapshot
    let note = ''
    if (isSync(action)) {
      if (!resume) await put('scan:' + uid, undefined)
      // 已有搜索缓存时只复制映射，不复制向量本体。冷启动先只取元数据。
      const warm = cache?.uid === uid ? cache : undefined
      d = warm
        ? {
            ...warm,
            vectors: Object.fromEntries(
              Object.entries(warm.vectors).map(([id, rows]) => [id, new Map(rows)])
            ),
          }
        : await loadMetadata(uid)
      const version = d.updatedAt
      const mode = d.videos.length ? action : 'full'
      const result = await scan(d, s.allowed, mode, progress)
      note = result.message
      if (d.updatedAt !== version || result.removed.size) await saveSync(d, result.removed)
      note += ' · 本次同步 ' + ((Date.now() - job.started) / 1000).toFixed(2) + ' 秒'
      await put('scan:' + uid, undefined)
      if (result.complete) {
        await put('cleanGuard:' + uid, undefined)
        await put('verify:' + uid, Date.now())
        if (mode === 'full') await put('full:' + uid, Date.now())
      } else await put('incomplete:' + uid, Date.now())
      if (!(await get('firstSync:' + uid))) await put('firstSync:' + uid, Date.now())
      if (loadingUid === uid) loading = undefined
      if (account === uid) {
        cache = warm ? d : undefined
        engine = undefined
      }
      if (s.davOn && !warm) d = await snapshot(uid)
    } else d = await snapshot(uid)
    if (action === 'import') {
      await progress('正在校验并导入备份')
      const file = await get<Blob>('import:' + uid)
      check(file, '未找到导入文件')
      try {
        d = await readBackup(file!, uid)
      } finally {
        await put('import:' + uid, undefined)
      }
      await saveSnapshot(d)
      await put('scan:' + uid, undefined)
      await put('cleanGuard:' + uid, undefined)
      await put('full:' + uid, Date.now())
      await put('verify:' + uid, Date.now())
    }
    if (action === 'delete') {
      await progress('正在删除本地向量索引')
      check(Object.hasOwn(d.vectors, model), '索引不存在')
      delete d.vectors[model]
      d.updatedAt = Date.now()
      s.confirmed = s.confirmed.filter((x) => x !== model)
      if (s.active === model) s.active = ''
      await saveSnapshot(d)
      await saveSettings(uid, s)
    }
    const requested = action === 'build' ? new Map(waiting(d, s).map((v) => [v.bvid, v])) : null
    if (action === 'dav' || (s.davOn && action === 'build')) {
      await progress('正在合并远端索引')
      const merged = await remote(d, s, davProgress)
      d = merged.data
      note += merged.note
      if (account === uid) {
        cache = d
        engine = undefined
      }
    }
    if (action === 'build') {
      const p = await profile(s, s.selected)
      if (!p || !s.confirmed.includes(s.selected) || model !== s.selected)
        throw new Error('请确认当前模型及待处理量后再建库')
      // 同步可能带来用户未确认的新条目，留给下次任务，避免本批费用超出预览。
      const approved = waiting(d, s).filter((v) => {
        const before = requested?.get(v.bvid)
        return before && before.title === v.title && before.intro === v.intro
      })
      await buildVectors(d, s.selected, p, approved, progress)
      s.active = s.selected
      await saveSettings(uid, s)
    }
    if (action === 'backup') {
      await progress('正在生成并下载本地备份')
      note = await saveBackup(d)
      await put('backup:' + uid, { time: Date.now(), version: d.updatedAt, location: note })
    }
    if (s.davOn && (isSync(action) || action === 'build')) {
      await progress('本地已写入，正在合并 WebDAV')
      const merged = await remote(d, s, davProgress)
      d = merged.data
      note += merged.note
    }
    if (uid === account && (!isSync(action) || s.davOn)) {
      cache = d
      engine = undefined
    }
    job.state = 'done'
    job.message = '任务完成 ' + note
  } catch (e) {
    job.state = pause ? 'paused' : 'failed'
    job.message = err(e)
    if (action !== 'build') {
      cache = undefined
      engine = undefined
    }
  } finally {
    delete job.current
    delete job.total
    try {
      await put(key, job)
      await chrome.alarms.clear('resume:' + uid)
    } finally {
      activeJob = undefined
      publish()
    }
  }
  return job
}

async function admin(m: {
  type: string
  uid: string
  action: Action
  model: string
  resume: boolean
  config: Settings
}) {
  const uid = await user(m.type === 'open')
  if (m.type === 'open') return { uid }
  check(uid === m.uid, '账号发生变化，请刷新设置页')
  if (m.type === 'exportBackup') return { location: await exportBackup(uid) }
  if (m.type === 'status') return status(uid)
  if (m.type === 'folders') return folderList(uid)
  if (m.type === 'job') {
    const saved = await get<Job>('job:' + uid)
    return activeJob?.uid === uid ? { job: activeJob.job, busy: true } : { job: saved, busy: false }
  }
  if (m.type === 'pause') {
    pause = true
    return { ok: true }
  }
  check(!activeJob && !cleaning(), '请等待任务结束或暂停后再修改')
  if (m.type === 'save') {
    const s = m.config
    if (!s.profiles.length) s.selected = s.active = ''
    if (!(await profile(s, s.active))) s.active = ''
    await saveSettings(uid, s)
    resetQueryFailures()
    engine = undefined
    return { ok: true }
  }
  if (m.type === 'run') {
    const s = await settings(uid)
    if (m.action === 'build' && !s.confirmed.includes(s.selected)) {
      check(s.selected === m.model, '模型已切换，请重试')
      s.confirmed.push(s.selected)
      await saveSettings(uid, s)
    }
    return start(uid, m.action, m.model, m.resume)
  }
  throw new Error('未知操作')
}

async function cleanAction(m: { type: string; uid: string; token?: string; kind?: CleanupKind }) {
  check(typeof m.uid === 'string' && /^\d+$/.test(m.uid), '请刷新设置页')
  if (m.type === 'cleanProgress') return cleanProgress(m.uid)
  if (m.type === 'cleanCancel') return cancelClean(m.uid, m.kind)
  check(!activeJob, '请等待索引任务结束或暂停后再清理')
  check(m.type === 'cleanPreview' || (m.type === 'cleanExecute' && !!m.token), '请先预览清理范围')
  try {
    return await runClean(m.uid, m.type === 'cleanPreview' ? undefined : m.token, () => snapshot(m.uid))
  } finally {
    engine = undefined
  }
}

chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (m.target === 'offscreen' || sender.id !== chrome.runtime.id) return
  if (m.type === 'taskProgress' || m.type === 'cleanupProgress') return
  const trusted = sender.url?.startsWith(chrome.runtime.getURL(''))
  const fromSpace = sender.url?.startsWith('https://space.bilibili.com/')
  if (!trusted && !fromSpace) return
  const optionsPage = sender.url?.split('#')[0] === chrome.runtime.getURL('options.html')
  const promise =
    optionsPage && m.type?.startsWith('clean')
      ? cleanAction(m)
      : ['account', 'info', 'search', 'options', 'deleteFavorites'].includes(m.type)
        ? page(m, fromSpace && sender.frameId === 0 ? sender.tab?.id : undefined)
        : trusted
          ? admin(m)
          : Promise.reject(new Error('不支持的页面操作'))
  promise.then(respond, (e) => respond({ error: err(e) }))
  return true
})

async function scheduled() {
  if (activeJob || cleaning()) return
  const uid = await user(true)
  const s = await settings(uid)
  const d = cache?.uid === uid ? cache : await loadMetadata(uid)
  const job = await get<Job>('job:' + uid)
  if (job?.state === 'running' && (isSync(job.action) || job.action === 'verify' || job.action === 'build')) {
    await start(uid, job.action, job.model, true)
    return
  }
  if (!d.folders.length && !s.davOn) return
  // 用户暂停的任务不得被定时核对覆盖。临时故障次日再试，避免反复调用。
  if (job?.state === 'paused' || (job?.state === 'failed' && Date.now() - job.started < day)) return
  const last = (await get<number>('full:' + uid)) ?? 0
  const verifiedAt = (await get<number>('verify:' + uid)) ?? last
  const retryAfter = ((await get<number>('incomplete:' + uid)) || 0) + day
  if (d.folders.length && Date.now() - verifiedAt >= 7 * day && Date.now() >= retryAfter) {
    const res = await start(uid, 'increment')
    if (res.state !== 'done') return
  } else if (s.davOn && Date.now() - ((await get<number>('dav:' + uid)) || 0) > 3600000) {
    const res = await start(uid, 'dav')
    if (res.state !== 'done') return
  }
  if (s.autoEmbed && s.confirmed.includes(s.selected) && waiting(await snapshot(uid), s).length)
    await start(uid, 'build', s.selected)
  const backup = await get<{ time: number; version: number }>('backup:' + uid)
  const since = backup?.time ?? (await get<number>('firstSync:' + uid)) ?? 0
  if (
    s.autoBackup &&
    Date.now() - since >= s.days * day &&
    backup?.version !== (cache?.uid === uid ? cache.updatedAt : (await loadMetadata(uid)).updatedAt)
  )
    await start(uid, 'backup')
}
async function init() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  if (!(await chrome.alarms.get('jobs'))) await chrome.alarms.create('jobs', { periodInMinutes: 30 })
}
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'jobs') void scheduled().catch(console.warn)
  if (alarm.name.startsWith('resume:') && !activeJob && !cleaning()) {
    const uid = alarm.name.slice(7)
    void get<Job>('job:' + uid)
      .then(async (job) => {
        if (!job || job.state !== 'running' || (await user(true)) !== uid) {
          await chrome.alarms.clear(alarm.name)
          return
        }
        await start(uid, job.action, job.model, true)
      })
      .catch(() => chrome.alarms.clear(alarm.name))
  }
})
chrome.runtime.onStartup.addListener(() => {
  void init().then(scheduled).catch(console.warn)
})
chrome.runtime.onInstalled.addListener(() => {
  void init()
})
chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage())
