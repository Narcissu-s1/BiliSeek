import type { CleanReply, PageInfo, PageMessage, SearchHit, SearchRequest, SearchResult } from './types.ts'

const lifetime = new AbortController()
const observer = new MutationObserver(schedule)
const refreshHint = '插件已更新，请刷新收藏页'

// 扩展重载后，旧标签页的 DOM 事件仍可能触发。只退出本页的旧脚本，不重新提交请求。
function detach() {
  if (lifetime.signal.aborted) return
  lifetime.abort()
  observer.disconnect()
  epoch++
  checkedUid = ''
  unmount(location.href === route)
}

function connected() {
  if (lifetime.signal.aborted) return false
  if (chrome.runtime?.id) return true
  detach()
  return false
}

async function send<T>(message: PageMessage): Promise<T> {
  if (!connected()) throw new Error(refreshHint)
  let reply
  try {
    // 上下文恰好在检查后失效时，sendMessage 可能同步抛错。
    reply = await chrome.runtime.sendMessage(message)
  } catch (error) {
    if (!connected() || /Extension context invalidated/i.test(String(error))) {
      detach()
      throw new Error(refreshHint)
    }
    throw error
  }
  if (!connected() || !reply) throw new Error(refreshHint)
  if (reply.error) throw new Error(reply.error)
  return reply as T
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

function spaceUid() {
  return location.pathname.match(/^\/(\d+)\/favlist\/?$/)?.[1]
}

// 使用收藏页本身的请求来源。防伪令牌只在隔离脚本内使用，不传给后台或页面脚本。
async function submitClean(uid: string, folderId: string, resources?: string): Promise<CleanReply> {
  const cookies = document.cookie
  const login = cookies.match(/(?:^|;\s*)DedeUserID=(\d+)(?:;|$)/)?.[1]
  const csrf = cookies.match(/(?:^|;\s*)bili_jct=([^;]+)/)?.[1]
  if (spaceUid() !== uid || login !== uid || !csrf || !/^\d+$/.test(folderId))
    return { error: '收藏页或登录账号已变化，请刷新本人的收藏页', rejected: true }
  try {
    const action = resources ? 'batch-del' : 'clean'
    const body = new URLSearchParams({ media_id: folderId, csrf })
    if (resources) body.set('resources', resources)
    const res = await fetch('https://api.bilibili.com/x/v3/fav/resource/' + action, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      signal: AbortSignal.timeout(18000),
      body,
    })
    if (!res.ok) {
      const reason =
        res.status === 412 || res.status === 429
          ? '，站点拒绝清理。请稍后在 B 站确认登录和收藏状态，避免连续重试'
          : ''
      return {
        error: 'B 站 HTTP ' + res.status + reason,
        rejected: [401, 403, 412, 429].includes(res.status),
      }
    }
    const result = await res.json()
    if (Number.isInteger(result?.code)) return { code: result.code }
  } catch {
    // 网络中断和跨域响应不可读时，站点可能已执行。不可再次提交。
  }
  return { error: '未能读取清理响应，请在 B 站核对结果', rejected: false }
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!connected()) return
  if (sender.id !== chrome.runtime.id || sender.tab || window !== window.top) return
  if (sender.url && sender.url !== chrome.runtime.getURL('background.js')) return
  if (m.type === 'cleanPageReady') {
    reply({ ready: !!m.uid && spaceUid() === m.uid })
    return
  }
  if (m.type === 'deletePageSubmit') {
    if (!/^\d+:2(,\d+:2)*$/.test(m.resources)) return
    submitClean(m.uid, m.folderId, m.resources).then(reply)
    return true
  }
  if (m.type !== 'cleanPageSubmit') return
  submitClean(m.uid, m.folderId).then(reply)
  return true
})

// 只接入收藏列表自己的搜索框，不碰顶部全站搜索和空间导航搜索。
function findNative() {
  const main = document.querySelector<HTMLElement>('.fav-list-main')
  const header = main?.querySelector<HTMLElement>(':scope > .fav-list-header')
  const input = header?.querySelector<HTMLInputElement>(
    'input.fav-list-header-filter__search, .fav-list-header-filter__search input'
  )
  if (!main || !header || !input || input.disabled || input.readOnly || !input.getClientRects().length) return
  return { main, header, input }
}

type Native = ReturnType<typeof findNative>

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  const two = (n: number) => String(n).padStart(2, '0')
  return (minutes >= 60 ? Math.floor(minutes / 60) + ':' : '') + two(minutes % 60) + ':' + two(seconds % 60)
}

function card(hit: SearchHit, debug: boolean) {
  const { video, highlights, scores } = hit
  const item = element('article', 'biliseek-card bili-video-card')
  const cover = element('div', 'biliseek-cover bili-video-card__cover')
  const link = element('a', 'bili-cover-card')
  link.href = 'https://www.bilibili.com/video/' + encodeURIComponent(video.bvid)
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.setAttribute('aria-label', video.title || video.bvid)
  const title = link.cloneNode(false) as HTMLAnchorElement
  title.className = 'biliseek-title'
  title.title = video.title
  const thumb = element('div', 'bili-cover-card__thumbnail')
  thumb.textContent = video.status === 'invalid' ? '视频已失效' : '暂无封面'
  // 仅从 B 站图片域加载封面，导入的备份不能指定任意跟踪地址。
  if (/^(?:https?:)?\/\/(?:[\w-]+\.)*hdslb\.com\//i.test(video.cover)) {
    const image = element('img')
    image.alt = ''
    image.loading = 'lazy'
    image.referrerPolicy = 'no-referrer'
    image.src = video.cover.replace(/^(https?:)?\/\//, 'https://')
    image.onerror = () => image.remove()
    thumb.append(image)
  }
  link.append(thumb)
  if (video.duration > 0) link.append(element('span', 'biliseek-duration', duration(video.duration)))
  cover.append(link)
  const pick = element('label', 'biliseek-pick')
  const box = element('input')
  box.type = 'checkbox'
  box.value = video.bvid
  box.setAttribute('aria-label', '选择 ' + (video.title || video.bvid))
  pick.append(box)
  cover.append(pick)
  let pos = 0
  for (const [start, end] of highlights) {
    title.append(video.title.slice(pos, start), element('mark', '', video.title.slice(start, end)))
    pos = end
  }
  title.append(video.title.slice(pos) || (!video.title ? video.bvid : ''))
  item.append(cover, title)
  if (video.author) item.append(element('div', 'biliseek-byline', video.author))
  if (debug && scores) {
    const details = element('details', 'biliseek-scores')
    details.append(element('summary', '', '检索评分'))
    for (const [key, value] of Object.entries(scores)) {
      const formatted = typeof value === 'number' ? Number(value.toFixed(5)) : value
      details.append(element('div', '', key + '  ' + (formatted ?? '—')))
    }
    item.append(details)
  }
  return item
}

const controls = `
  <div class="biliseek-tools">
    <div class="biliseek-brand"><span></span>增强搜索</div>
    <select id="biliseek-mode" aria-label="检索模式">
      <option value="mixed">混合检索</option><option value="keyword">关键词</option><option value="semantic">语义检索</option>
    </select>
    <select id="biliseek-status" aria-label="收藏状态">
      <option value="active">正常收藏</option><option value="invalid">失效记录</option><option value="trash">回收站</option>
    </select>
    <details id="biliseek-scope"><summary>全部收藏夹</summary><div class="biliseek-checks"></div></details>
    <label class="biliseek-slider">严格<input type="range" id="biliseek-range" aria-label="搜索宽松度" min="0" max="100" value="50">宽松</label>
    <button type="button" id="biliseek-settings">设置</button>
    <button type="button" id="biliseek-close">退出增强</button>
  </div>
  <div class="biliseek-meta">
    <span id="biliseek-notice" role="status"></span>
    <button type="button" id="biliseek-batch" hidden>批量删除</button>
    <label id="biliseek-select" hidden><input type="checkbox" id="biliseek-all"> 全选已加载</label>
    <button type="button" id="biliseek-delete" hidden></button>
    <span id="biliseek-feedback" role="status"></span>
    <button type="button" id="biliseek-export" hidden>导出评分</button>
  </div>
  <div id="biliseek-results"></div>
  <button type="button" id="biliseek-more" hidden>加载更多</button>`

function openPanel(info: PageInfo, native: Native, launcher: HTMLElement) {
  const panel = element('section')
  panel.id = 'biliseek-panel'
  panel.setAttribute('aria-label', 'BiliSeek 收藏搜索')
  panel.innerHTML = controls
  if (!native) {
    panel.className = 'biliseek-floating'
    const bar = element('div', 'biliseek-form')
    bar.innerHTML =
      '<input id="biliseek-input" type="search" aria-label="搜索收藏"><button type="button" id="biliseek-submit">搜索</button>'
    panel.prepend(bar)
    document.body.append(panel)
  } else {
    native.header.after(panel)
    native.main.classList.add('biliseek-active')
  }
  launcher.hidden = true
  const get = <T extends HTMLElement>(id: string) => panel.querySelector<T>('#biliseek-' + id)!
  const input = native?.input ?? get<HTMLInputElement>('input')
  const mode = get<HTMLSelectElement>('mode')
  const status = get<HTMLSelectElement>('status')
  const range = get<HTMLInputElement>('range')
  const scope = get<HTMLDetailsElement>('scope')
  const summary = scope.querySelector('summary')!
  const checks = scope.querySelector('div')!
  const notice = get('notice')
  const results = get('results')
  const more = get<HTMLButtonElement>('more')
  const batch = get<HTMLButtonElement>('batch')
  const select = get('select')
  const selectAll = get<HTMLInputElement>('all')
  const remove = get<HTMLButtonElement>('delete')
  const feedback = get('feedback')
  const exportButton = get<HTMLButtonElement>('export')
  const initial = { value: input.value, placeholder: input.getAttribute('placeholder'), y: window.scrollY }
  const controller = new AbortController()
  const events = { capture: true, signal: controller.signal }
  const selected = new Set<string>()
  let revision = 0
  let timer = 0
  let submitted = false
  let composing = false
  let current: SearchRequest | undefined
  let total = 0
  let pending = false
  let deleting = false

  const memberships = new Map<string, string[]>()
  function picks() {
    return [...results.querySelectorAll<HTMLInputElement>('.biliseek-pick input')]
  }
  function updateBatch(editing: boolean) {
    results.classList.toggle('biliseek-editing', editing)
    batch.hidden = !results.childElementCount || status.value !== 'active'
    batch.textContent = editing ? '取消选择' : '批量删除'
    batch.disabled = deleting
    select.hidden = remove.hidden = !editing
    if (!editing) {
      for (const box of picks()) box.checked = false
      return
    }
    const boxes = picks()
    const count = boxes.filter(box => box.checked).length
    selectAll.checked = count === boxes.length
    selectAll.indeterminate = count > 0 && count < boxes.length
    remove.textContent = deleting ? '正在删除…' : '删除所选（' + count + '）'
    remove.disabled = !count || deleting
    selectAll.disabled = deleting
    for (const box of boxes) box.disabled = deleting
  }
  batch.onclick = () => updateBatch(select.hidden)
  results.onchange = () => updateBatch(true)
  selectAll.onchange = () => {
    for (const box of picks()) box.checked = selectAll.checked
    updateBatch(true)
  }
  remove.onclick = async () => {
    if (deleting || !current || current.status !== 'active') return
    const chosen = picks().filter(box => box.checked).map(box => box.value)
    const groups = info.folders
      .filter(f => !selected.size || selected.has(f.id))
      .map(f => ({
        folderId: f.id,
        title: f.title,
        bvids: chosen.filter(bv => memberships.get(bv)?.includes(f.id)),
      }))
      .filter(group => group.bvids.length)
    if (!chosen.length || !groups.length) return
    const scopeText = groups.map(g => '「' + g.title + '」' + g.bvids.length + ' 条').join('\n')
    if (!confirm('确定从以下 B 站收藏夹取消收藏所选的 ' + chosen.length + ' 个视频？\n' +
      scopeText + '\n其他收藏夹不受影响。站内操作无法撤销。')) return
    deleting = true
    updateBatch(true)
    try {
      const result = await send<{ message: string; info: Omit<PageInfo, 'model'> }>({
        type: 'deleteFavorites', uid: info.uid, groups,
      })
      Object.assign(info, result.info)
      refresh()
      feedback.textContent = result.message
    } catch (error) {
      feedback.textContent = error instanceof Error ? error.message : '删除失败'
    } finally {
      deleting = false
      updateBatch(!select.hidden)
    }
  }

  function dispose(restore: boolean) {
    revision++
    clearTimeout(timer)
    controller.abort()
    panel.remove()
    launcher.hidden = false
    if (native) {
      native.main.classList.remove('biliseek-active', 'biliseek-showing')
      if (initial.placeholder == null) input.removeAttribute('placeholder')
      else input.placeholder = initial.placeholder
      if (restore) {
        input.value = initial.value
        window.scrollTo({ top: initial.y, behavior: 'instant' })
      } else if (input.value === lastValue) input.value = ''
    }
  }

  function search(request: SearchRequest) {
    return send<SearchResult>({ type: 'search', uid: info.uid, request })
  }

  async function load(request: SearchRequest, version: number) {
    if (version !== revision || pending) return
    pending = true
    more.disabled = true
    notice.textContent = request.offset ? '正在加载更多…' : '正在搜索…'
    try {
      const response = await search(request)
      if (version !== revision || spaceUid() !== info.uid) return
      total = response.total
      for (const { video } of response.hits) memberships.set(video.bvid, video.folders)
      results.append(...response.hits.map((hit) => card(hit, info.debug)))
      updateBatch(!select.hidden)
      more.hidden = !response.hits.length || results.childElementCount >= total
      const preview = mode.value === 'mixed' && request.mode === 'keyword' && request.text
      const count = total ? total.toLocaleString() + ' 条结果' : '没有匹配项'
      const hint = preview ? '回车补充语义结果' : !total && request.text ? '请更换关键词或放宽范围' : ''
      notice.textContent = [count, response.notice, hint].filter(Boolean).join(' · ')
      exportButton.hidden = !info.debug || !total
    } catch (error) {
      if (version !== revision) return
      notice.textContent = error instanceof Error ? error.message : '检索失败，请重试'
      results.replaceChildren()
      updateBatch(false)
      more.hidden = exportButton.hidden = true
    } finally {
      if (version === revision) {
        pending = false
        more.disabled = false
      }
    }
  }

  let lastValue = input.value
  function refresh(delay = 0) {
    const version = ++revision
    clearTimeout(timer)
    pending = false
    current = undefined
    lastValue = input.value
    memberships.clear()
    const text = input.value.trim()
    const waiting = mode.value === 'semantic' && !submitted && text
    const browse = status.value !== 'active' && !text
    results.replaceChildren()
    updateBatch(false)
    feedback.textContent = ''
    more.hidden = exportButton.hidden = true
    exportButton.disabled = false
    range.disabled = mode.value === 'keyword'
    scope.hidden = status.value === 'trash'
    native?.main.classList.toggle('biliseek-showing', !!text || browse)
    if (!text && !browse) {
      notice.textContent = info.count
        ? '已收录 ' + info.count.toLocaleString() + ' 条 · 语义就绪 ' + info.ready.toLocaleString() + ' 条'
        : '尚无索引，请在设置中同步收藏夹'
      return
    }
    if (waiting) {
      notice.textContent = '按回车开始语义检索'
      return
    }
    current = {
      text,
      mode: (submitted && text ? mode.value : 'keyword') as SearchRequest['mode'],
      status: status.value as SearchRequest['status'],
      folders: scope.hidden ? [] : [...selected],
      looseness: Number(range.value),
      offset: 0,
      limit: 30,
      debug: info.debug,
    }
    const request = current
    timer = window.setTimeout(() => load(request, version), delay)
  }

  function submit() {
    if (composing) return
    submitted = true
    refresh()
  }
  function preview() {
    submitted = false
    refresh(125)
  }

  function checkbox(label: string, value: string) {
    const row = element('label')
    const box = element('input')
    box.type = 'checkbox'
    box.value = value
    row.append(box, element('span', '', label))
    checks.append(row)
    return box
  }
  let all: HTMLInputElement
  let boxes: HTMLInputElement[]
  function updateScope() {
    all.checked = !selected.size
    summary.textContent = selected.size ? '已选 ' + selected.size + ' 个收藏夹' : '全部收藏夹'
  }
  function loadFolders() {
    checks.replaceChildren()
    all = checkbox('全部已索引收藏夹', '')
    boxes = info.folders.map((folder) => {
      const box = checkbox(folder.title, folder.id)
      box.checked = selected.has(folder.id)
      return box
    })
    updateScope()
  }
  loadFolders()
  checks.onchange = (event) => {
    const target = event.target as HTMLInputElement
    if (target === all) {
      selected.clear()
      boxes.forEach((box) => {
        box.checked = false
      })
    } else if (target.checked) selected.add(target.value)
    else selected.delete(target.value)
    updateScope()
    refresh()
  }
  mode.onchange = () => {
    submitted = false
    refresh()
    input.focus({ preventScroll: true })
  }
  status.onchange = () => refresh()
  range.oninput = () => refresh(100)
  more.onclick = () => {
    if (current) void load({ ...current, offset: results.childElementCount }, revision)
  }
  get('settings').onclick = () => {
    void send({ type: 'options' }).catch((error) => {
      notice.textContent = error.message
    })
  }
  get('close').onclick = closePanel
  if (!native) get('submit').onclick = submit
  exportButton.onclick = async () => {
    if (!current || !info.debug) return
    const version = revision
    const request = current
    exportButton.disabled = true
    const rows: object[] = []
    try {
      while (rows.length < total) {
        const batch = await search({ ...request, offset: rows.length, limit: 500 })
        if (version !== revision) return
        if (!batch.hits.length || batch.total !== total) throw new Error('结果已变化，请重新搜索后导出')
        for (const hit of batch.hits)
          rows.push({ bvid: hit.video.bvid, title: hit.video.title, ...hit.scores })
      }
      const json = JSON.stringify({ model: info.model, request, rows }, null, 2)
      const file = element('a')
      file.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
      file.download = 'BiliSeek-scores-' + Date.now() + '.json'
      file.click()
      setTimeout(() => URL.revokeObjectURL(file.href), 30000)
    } catch (error) {
      if (version === revision) notice.textContent = error instanceof Error ? error.message : '导出失败'
    } finally {
      if (version === revision) exportButton.disabled = false
    }
  }

  // 在原生组件之前截取事件。退出时恢复原值，Vue 的原生查询状态保持不变。
  const root = native?.main ?? panel
  const wrapper = input.closest('.vui_input, .fav-list-header-filter__search:not(input)')
  for (const type of [
    'beforeinput',
    'input',
    'search',
    'change',
    'keydown',
    'keyup',
    'keypress',
    'compositionstart',
    'compositionend',
  ]) {
    root.addEventListener(
      type,
      (event) => {
        if (event.target !== input || !connected()) return
        event.stopImmediatePropagation()
        if (type === 'compositionstart') composing = true
        if (type === 'compositionend') composing = false
        if (type === 'input' || type === 'compositionend') {
          if (!composing && !(event as InputEvent).isComposing) preview()
        }
        if (type !== 'keydown') return
        const key = event as KeyboardEvent
        if (composing || key.isComposing || key.keyCode === 229) return
        if (key.key === 'Enter') {
          key.preventDefault()
          submit()
        } else if (key.key === 'Escape') {
          key.preventDefault()
          if (input.value) {
            input.value = ''
            preview()
          } else closePanel()
        }
      },
      events
    )
  }
  input.form?.addEventListener(
    'submit',
    (event) => {
      if (!connected()) return
      event.preventDefault()
      event.stopImmediatePropagation()
      submit()
    },
    events
  )
  document.addEventListener(
    'click',
    (event) => {
      if (!connected()) return
      const target = event.target as Element
      if (!scope.contains(target)) scope.open = false
      if (!wrapper?.contains(target) || !target.closest('.vui_input__suffix, button[type=submit]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (target.closest('.vui_input-clear')) {
        input.value = ''
        preview()
      } else submit()
    },
    events
  )
  input.placeholder = '搜索收藏标题或简介'
  input.focus({ preventScroll: true })
  refresh()
  function update(next: PageInfo) {
    // 设置页返回时刷新索引状态和可见范围，模型变化后需要重新提交查询。
    if (JSON.stringify(info) === JSON.stringify(next)) return
    const reset =
      next.model !== info.model ||
      [...selected].some((id) => !next.folders.some((folder) => folder.id === id))
    info = next
    if (reset) {
      selected.clear()
      input.value = ''
      submitted = false
    }
    loadFolders()
    refresh()
  }
  return { panel, dispose, update }
}

let session: ReturnType<typeof openPanel> | undefined
let binding: { launcher: HTMLButtonElement; native: Native; uid: string } | undefined
let route = ''
let checkedUid = ''
let epoch = 0
let scheduled = false

function closePanel() {
  session?.dispose(true)
  session = undefined
}

function unmount(restore = false) {
  session?.dispose(restore)
  session = undefined
  binding?.launcher.remove()
  binding = undefined
}

function mount() {
  if (!checkedUid || checkedUid !== spaceUid()) return
  const native = findNative()
  if (
    binding?.launcher.isConnected &&
    native?.input === binding.native?.input &&
    (!session || session.panel.isConnected)
  )
    return
  unmount()
  const launcher = element('button', '', '增强搜索')
  launcher.type = 'button'
  launcher.id = 'biliseek-launch'
  const entry = { launcher, native, uid: checkedUid }
  binding = entry
  if (native) {
    const right = native.header.querySelector('.fav-list-header-filter__right') ?? native.header
    right.prepend(launcher)
  } else {
    launcher.className = 'biliseek-fixed'
    document.body.append(launcher)
  }
  launcher.onclick = async () => {
    launcher.disabled = true
    try {
      const info = await send<PageInfo>({ type: 'info' })
      if (binding !== entry) return
      if (!info.uid || info.uid !== spaceUid()) {
        unmount()
        return
      }
      session = openPanel(info, native, launcher)
    } catch (error) {
      launcher.title = error instanceof Error ? error.message : '请刷新页面'
      launcher.textContent = '重试增强搜索'
    } finally {
      launcher.disabled = false
    }
  }
}

async function checkAccount() {
  const version = ++epoch
  const uid = spaceUid()
  if (!uid) return
  const info = await send<PageInfo>({ type: 'info' }).catch(() => undefined)
  if (version !== epoch || uid !== spaceUid()) return
  checkedUid = info?.uid === uid ? uid : ''
  if (!checkedUid || !info) unmount()
  else {
    mount()
    session?.update(info)
  }
}

function reconcile() {
  scheduled = false
  if (!connected()) return
  if (location.href !== route) {
    route = location.href
    checkedUid = ''
    unmount()
    void checkAccount()
  } else mount()
}

function schedule() {
  if (scheduled || (!checkedUid && location.href === route)) return
  scheduled = true
  requestAnimationFrame(reconcile)
}

const events = { signal: lifetime.signal }
observer.observe(document.documentElement, { subtree: true, childList: true })
window.addEventListener('popstate', schedule, events)
window.addEventListener('hashchange', schedule, events)
window.addEventListener(
  'focus',
  () => {
    if (spaceUid()) void checkAccount()
  },
  events
)
window.addEventListener(
  'pageshow',
  (event) => {
    if (event.persisted) void checkAccount()
  },
  events
)
reconcile()
