import type { CleanReply, PageInfo, PageMessage } from './types.ts'
import { element } from './content/cards.ts'
import { findNative, spaceUid, type Native } from './content/native-bridge.ts'
import { openPanel } from './content/panel.ts'

const lifetime = new AbortController()
const systemTheme = matchMedia('(prefers-color-scheme: dark)')
let themeFrame = 0
const styles = new MutationObserver((changes) => {
  const isStyle = (node: Node) => node instanceof HTMLStyleElement || node instanceof HTMLLinkElement
  for (const change of changes) {
    if (
      isStyle(change.target) ||
      change.target.parentElement instanceof HTMLStyleElement ||
      [...change.addedNodes, ...change.removedNodes].some(isStyle)
    ) {
      scheduleTheme()
      break
    }
  }
})
const observer = new MutationObserver((changes) => {
  if (changes.some(change => change.type === 'attributes')) inspectNative = true
  if (location.href !== route || inspectNative || !stable()) schedule()
})
const resize = new ResizeObserver(() => {
  inspectNative = true
  schedule()
})
const refreshHint = '插件已更新，请刷新收藏页'

// 扩展重载后，旧标签页的 DOM 事件仍可能触发。只退出本页的旧脚本，不重新提交请求。
function detach() {
  if (lifetime.signal.aborted) return
  lifetime.abort()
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

let session: ReturnType<typeof openPanel> | undefined
let binding: { launcher: HTMLButtonElement; native: Native; uid: string; verify: () => void } | undefined
let route = ''
let checkedUid = ''
let epoch = 0
let scheduled = false
let inspectNative = false

function closePanel() {
  session?.dispose(true)
  session = undefined
}

function unmount(restore = false) {
  session?.dispose(restore)
  session = undefined
  binding?.launcher.remove()
  binding = undefined
  observer.disconnect()
  resize.disconnect()
  styles.disconnect()
  document.head.removeEventListener('load', onStyleLoad, true)
  cancelAnimationFrame(themeFrame)
  themeFrame = 0
}

function stable() {
  return (
    binding?.launcher.isConnected &&
    binding.native?.input.isConnected &&
    binding.native.header.contains(binding.native.input) &&
    binding.native.header.contains(binding.launcher) &&
    (!session || session.panel.isConnected)
  )
}

// 找到原生入口后，只跟踪它和启动按钮到根节点的路径。站内其他子树和搜索结果的变化无需重查布局。
function watch(native: Native, launcher: HTMLElement) {
  styles.observe(document.head, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ['href', 'rel', 'media', 'disabled', 'type'],
  })
  document.head.addEventListener('load', onStyleLoad, true)
  const attributeFilter = ['class', 'style', 'hidden', 'disabled', 'readonly', 'data-theme', 'theme']
  if (!native) {
    observer.observe(document.documentElement, { childList: true, attributeFilter })
    observer.observe(document.body, { subtree: true, childList: true, attributeFilter })
    return
  }
  resize.observe(native.input)
  for (const start of [native.input, launcher.parentElement]) {
    for (let node: HTMLElement | null = start; node; node = node.parentElement) {
      observer.observe(node, { childList: true, attributeFilter })
    }
  }
}

// 外链插入时样式可能尚未生效。加载完成后只更新配色，不重新定位搜索框。
function onStyleLoad(event: Event) {
  if (event.target instanceof HTMLLinkElement && event.target.relList.contains('stylesheet')) scheduleTheme()
}

function scheduleTheme() {
  if (!binding || themeFrame) return
  themeFrame = requestAnimationFrame(() => {
    themeFrame = 0
    if (connected()) syncTheme()
  })
}

// 读取站点实际背景色，兼容系统与站内手动主题相反的情况。
function syncTheme() {
  if (!binding) return
  const background = getComputedStyle(session?.panel ?? binding.launcher, '::after').color
  const color = background.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/)
  const dark = color && Number(color[4] ?? 1) > 0
    ? Number(color[1]) * 299 + Number(color[2]) * 587 + Number(color[3]) * 114 < 128000
    : systemTheme.matches
  const theme = dark ? 'dark' : 'light'
  binding.launcher.dataset.biliseekTheme = theme
  if (session) session.panel.dataset.biliseekTheme = theme
}

function mount() {
  if (!checkedUid || checkedUid !== spaceUid()) return
  if (stable() && !inspectNative) return
  inspectNative = false
  const native = findNative()
  if (
    binding?.launcher.isConnected &&
    native?.input === binding.native?.input &&
    native?.header === binding.native?.header &&
    (!native || native.header.contains(binding.launcher)) &&
    (!session || session.panel.isConnected)
  ) {
    syncTheme()
    return
  }
  unmount()
  const launcher = element('button', '', '增强搜索')
  launcher.type = 'button'
  launcher.id = 'biliseek-launch'
  const entry = { launcher, native, uid: checkedUid, verify }
  binding = entry
  if (native) {
    const right = native.header.querySelector('.fav-list-header-filter__right') ?? native.header
    right.prepend(launcher)
  } else {
    launcher.className = 'biliseek-fixed'
    document.body.append(launcher)
  }
  watch(native, launcher)
  syncTheme()
  let pending = false
  let warmedAt = 0
  async function verify() {
    if (pending || binding !== entry || entry.uid !== spaceUid()) return
    pending = true
    epoch++
    try {
      const info = await send<PageInfo>({ type: 'info' })
      if (binding !== entry) return
      if (info.uid !== entry.uid || info.uid !== spaceUid()) {
        checkedUid = ''
        unmount()
        return
      }
      warmedAt = Date.now()
      session?.update(info)
    } catch (error) {
      if (binding !== entry || !session) return
      if (session.panel.ariaBusy === 'true') {
        session.failed(error instanceof Error ? error.message : '未能读取收藏索引')
      } else {
        checkedUid = ''
        unmount()
      }
    } finally {
      pending = false
    }
  }
  function warm() {
    if (Date.now() - warmedAt > 5000) void verify()
  }
  launcher.onpointerenter = warm
  launcher.onfocus = warm
  launcher.onclick = () => {
    if (binding !== entry || session || !connected() || entry.uid !== spaceUid()) return
    session = openPanel(entry.uid, native, launcher, { send, connected, closePanel, verify })
    syncTheme()
    void verify()
  }
}

async function checkAccount() {
  const uid = spaceUid()
  if (!uid) return
  if (session && binding?.uid === uid) {
    binding.verify()
    return
  }
  const version = ++epoch
  const info = await send<{ uid: string }>({ type: 'account' }).catch(() => undefined)
  if (version !== epoch || uid !== spaceUid()) return
  checkedUid = info?.uid === uid ? uid : ''
  if (!checkedUid) unmount()
  else mount()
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
systemTheme.addEventListener('change', scheduleTheme, events)
const navigation = (window as Window & { navigation?: EventTarget }).navigation
navigation?.addEventListener('currententrychange', schedule, events)
window.addEventListener('resize', () => {
  inspectNative = true
  schedule()
}, events)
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
