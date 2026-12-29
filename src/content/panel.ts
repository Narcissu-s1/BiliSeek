import type { DeleteRequest, PageInfo, PageMessage, SearchRequest, SearchResult, Video } from '../types.ts'
import { setupBatch } from './batch.ts'
import { setupScope } from './scope.ts'
import { card, element } from './cards.ts'
import { bindInput, spaceUid, type Native } from './native-bridge.ts'
import panelCss from '../panel.css'

type Host = {
  send<T>(message: PageMessage): Promise<T>
  connected(): boolean
  closePanel(): void
  verify(): void
}

type Deletion = {
  message: string
  info: PageInfo
  removed: { folderId: string; bvids: string[] }[]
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
    <button type="button" id="biliseek-scope" popovertarget="biliseek-folders">全部收藏夹</button>
    <div class="biliseek-checks" id="biliseek-folders" popover="auto" role="group" aria-label="检索范围"></div>
    <label class="biliseek-slider">严格<input type="range" id="biliseek-range" aria-label="搜索宽松度" min="0" max="100" value="50">宽松</label>
    <button type="button" id="biliseek-settings">设置</button>
    <button type="button" id="biliseek-close">退出增强</button>
  </div>
  <div class="biliseek-meta">
    <span id="biliseek-notice" role="status"></span>
    <button type="button" id="biliseek-sync" hidden>前往同步收藏夹</button>
    <button type="button" id="biliseek-batch" hidden>批量删除</button>
    <label id="biliseek-select" hidden><input type="checkbox" id="biliseek-all"> 全选已加载</label>
    <button type="button" id="biliseek-delete" hidden></button>
    <span id="biliseek-feedback" role="status"></span>
    <button type="button" id="biliseek-export" hidden>导出评分</button>
  </div>
  <div id="biliseek-results"></div>
  <button type="button" id="biliseek-more" hidden>加载更多</button>`

export function openPanel(uid: string, native: Native, launcher: HTMLElement, host: Host) {
  const { send, connected, closePanel } = host
  const container = element('div')
  container.id = 'biliseek-panel'
  container.ariaBusy = 'true'
  const root = container.attachShadow({ mode: 'open' })
  const styles = new CSSStyleSheet()
  styles.replaceSync(panelCss)
  root.adoptedStyleSheets = [styles]
  const panel = element('section')
  panel.setAttribute('aria-label', 'BiliSeek 收藏搜索')
  panel.innerHTML = controls
  root.append(panel)
  if (!native) {
    container.className = 'biliseek-floating'
    const bar = element('div', 'biliseek-form')
    bar.innerHTML =
      '<input id="biliseek-input" type="search" aria-label="搜索收藏"><button type="button" id="biliseek-submit">搜索</button>'
    panel.prepend(bar)
    document.body.append(container)
  } else {
    native.header.after(container)
    native.main.classList.add('biliseek-active')
  }
  launcher.hidden = true
  const get = <T extends HTMLElement>(id: string) => panel.querySelector<T>('#biliseek-' + id)!
  const input = native?.input ?? get<HTMLInputElement>('input')
  const mode = get<HTMLSelectElement>('mode')
  const status = get<HTMLSelectElement>('status')
  const range = get<HTMLInputElement>('range')
  const sync = get<HTMLButtonElement>('sync')
  const notice = get('notice')
  const results = get('results')
  const more = get<HTMLButtonElement>('more')
  const exportButton = get<HTMLButtonElement>('export')
  const initial = { value: input.value, placeholder: input.getAttribute('placeholder'), y: window.scrollY }
  const controller = new AbortController()
  const scope = setupScope(panel, controller.signal, refresh)
  const { selected } = scope
  let info: PageInfo = { uid, count: 0, ready: 0, folders: [], debug: false, model: '' }
  let verifying = true
  let failure = ''
  mode.value = 'keyword'
  mode.disabled = status.disabled = scope.button.disabled = true
  let revision = 0
  let timer = 0
  let submitted = false
  let fallbackNotice = ''
  let current: SearchRequest | undefined
  let total = 0
  const videos = new Map<string, Video>()
  const batch = setupBatch(root, controller.signal, videos, visibleFolders, deleteFavorites)

  function visibleFolders() {
    return info.folders.filter(folder => !selected.size || selected.has(folder.id))
  }

  function updateModes() {
    const available = !!info.model && info.ready > 0
    for (const option of mode.options) {
      option.disabled = option.value !== 'keyword' && !available
      option.title = option.disabled ? '请先配置模型并生成向量' : ''
    }
    if (!available) mode.value = 'keyword'
    sync.hidden = info.count > 0 || status.value !== 'active'
  }

  async function deleteFavorites(groups: DeleteRequest['groups']) {
    if (current?.status !== 'active') return
    const version = revision
    more.disabled = exportButton.disabled = true
    let result: Deletion
    try {
      result = await send<Deletion>({ type: 'deleteFavorites', uid: info.uid, groups })
    } finally {
      if (version === revision) more.disabled = exportButton.disabled = false
    }
    if (controller.signal.aborted) return
    info = result.info
    updateModes()
    if (revision !== version) {
      refresh()
    } else if (result.removed.length) {
      const loaded = results.childElementCount
      batch.applyRemoved(result.removed)
      // 语义门槛、关键词排名和分页边界可能改变，按原加载深度重新核对，期间保留剩余卡片。
      if (current.mode !== 'keyword' || current.debug || total > loaded) {
        if (mode.value === 'keyword') {
          current.mode = 'keyword'
          range.disabled = true
        }
        const limit = current.debug ? Math.min(loaded, 500) : current.limit
        await load({ ...current, limit }, ++revision, loaded)
      } else {
        total = results.childElementCount
        showCount(current)
      }
    }
    batch.feedback.textContent = result.message
  }

  function dispose(restore: boolean) {
    revision++
    clearTimeout(timer)
    controller.abort()
    container.remove()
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

  function showCount(request: SearchRequest) {
    const preview = mode.value === 'mixed' && request.mode === 'keyword' && request.text
    const count = total ? total.toLocaleString() + ' 条结果' : '没有匹配项'
    const hint = preview ? '回车补充语义结果' : !total && request.text ? '请更换关键词或放宽范围' : ''
    notice.textContent = [count, fallbackNotice || hint].filter(Boolean).join(' · ')
    exportButton.hidden = !info.debug || !total
    more.hidden = results.childElementCount >= total
    more.textContent = '加载更多（已显示 ' + results.childElementCount + ' / ' + total + '）'
  }

  function busy(active: boolean, appending = false) {
    results.ariaBusy = String(active)
    results.inert = active && !appending
    more.ariaBusy = String(active && appending)
    more.disabled = active
    if (active && appending) more.textContent = '加载中…'
  }

  async function load(request: SearchRequest, version: number, depth = 0) {
    if (version !== revision) return
    if (request.offset || depth) {
      busy(true, request.offset > 0)
      batch.render()
    }
    try {
      const response = await search(request)
      if (version !== revision || spaceUid() !== info.uid) return
      range.disabled = !response.semanticUsed
      // 降级后，分页、筛选和评分导出沿用同一份关键词结果，回车才重试模型。
      if (!response.semanticUsed && response.notice) {
        fallbackNotice = response.notice
        request.mode = 'keyword'
        if (current) current.mode = 'keyword'
      }
      while (response.hits.length < Math.min(depth, response.total)) {
        const next = await search({ ...request, offset: response.hits.length })
        if (version !== revision || spaceUid() !== info.uid) return
        if (!next.hits.length || next.total !== response.total) throw new Error('结果已变化，请重新搜索')
        response.hits.push(...next.hits)
      }
      total = response.total
      const folders = request.status === 'active' ? visibleFolders() : info.folders
      const names = new Map(folders.map(folder => [folder.id, folder.title]))
      const retained = new Map<string, HTMLElement>()
      if (depth && !info.debug) {
        for (const box of results.querySelectorAll<HTMLInputElement>('.biliseek-pick input'))
          retained.set(box.value, box.closest('article')!)
      }
      const cards = response.hits.map(hit => retained.get(hit.video.bvid) ?? card(hit, info.debug, names))
      if (request.offset) results.append(...cards)
      else {
        results.replaceChildren(...cards)
        videos.clear()
      }
      for (const { video } of response.hits) videos.set(video.bvid, video)
      showCount(request)
      if (!response.hits.length) more.hidden = true
    } catch (error) {
      if (version !== revision) return
      notice.textContent = error instanceof Error ? error.message : '检索失败，请重试'
      if (request.offset) more.textContent = '加载失败，点击重试'
      else {
        results.replaceChildren()
        videos.clear()
        more.hidden = exportButton.hidden = true
      }
    } finally {
      if (version === revision) {
        busy(false)
        batch.render()
      }
    }
  }

  let lastValue = input.value
  function refresh(delay = 0) {
    const version = ++revision
    clearTimeout(timer)
    current = undefined
    lastValue = input.value
    const text = input.value.trim()
    const waiting = mode.value === 'semantic' && !submitted && text
    const browse = status.value !== 'active' && !text
    const searching = (!!text || browse) && !waiting
    busy(searching)
    batch.reset()
    more.hidden = exportButton.hidden = true
    exportButton.disabled = false
    if (!submitted || !text || mode.value === 'keyword' || fallbackNotice) range.disabled = true
    scope.show(status.value !== 'trash')
    sync.hidden = verifying || info.count > 0 || status.value !== 'active'
    native?.main.classList.toggle('biliseek-showing', !!text || browse)
    if (verifying) {
      notice.textContent = failure || '正在读取收藏索引…'
      return
    }
    if (!searching) {
      results.replaceChildren()
      videos.clear()
      batch.render(false)
      if (waiting) notice.textContent = '按回车开始语义检索'
      else notice.textContent = info.count
        ? '已收录 ' + info.count.toLocaleString() + ' 条 · 语义就绪 ' + info.ready.toLocaleString() + ' 条'
        : '尚无索引'
      return
    }
    notice.textContent = '正在搜索…'
    current = {
      text,
      mode: (submitted && text && !fallbackNotice ? mode.value : 'keyword') as SearchRequest['mode'],
      status: status.value as SearchRequest['status'],
      folders: status.value === 'trash' ? [] : [...selected],
      looseness: Number(range.value),
      offset: 0,
      limit: 30,
      debug: info.debug,
    }
    const request = current
    timer = window.setTimeout(() => load(request, version), delay)
  }

  function submit() {
    if (verifying) {
      failure = ''
      host.verify()
    }
    fallbackNotice = ''
    submitted = true
    refresh()
  }
  function preview() {
    fallbackNotice = ''
    submitted = false
    refresh(125)
  }

  mode.onchange = () => {
    fallbackNotice = ''
    submitted = false
    refresh()
    input.focus({ preventScroll: true })
  }
  status.onchange = () => refresh()
  range.oninput = () => {
    if (!range.disabled) refresh(100)
  }
  more.onclick = () => {
    if (current) void load({ ...current, offset: results.childElementCount }, revision)
  }
  function openSettings(section?: 'library') {
    void send({ type: 'options', section }).catch((error) => {
      notice.textContent = error.message
    })
  }
  get('settings').onclick = () => openSettings()
  sync.onclick = () => openSettings('library')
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

  bindInput(native?.main ?? panel, input, controller.signal, connected, preview, submit, closePanel)
  input.placeholder = '搜索收藏标题或简介'
  input.focus({ preventScroll: true })
  refresh()
  function update(next: PageInfo) {
    if (!verifying && JSON.stringify(info) === JSON.stringify(next)) return
    const reset = !verifying && (
      next.model !== info.model ||
      [...selected].some((id) => !next.folders.some((folder) => folder.id === id))
    )
    if (verifying) {
      verifying = false
      container.ariaBusy = 'false'
      mode.disabled = status.disabled = scope.button.disabled = false
      if (next.model && next.ready) mode.value = 'mixed'
    }
    info = next
    updateModes()
    if (reset) {
      fallbackNotice = ''
      selected.clear()
      submitted = false
    }
    scope.loadFolders(info.folders)
    refresh()
  }
  function failed(message: string) {
    failure = message + '，按回车重试'
    notice.textContent = failure
  }
  return { panel: container, dispose, update, failed }
}
