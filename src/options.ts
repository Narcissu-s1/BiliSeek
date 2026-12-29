import { modelId, settings, type Settings } from './config.ts'
import { put } from './db.ts'
import { ask } from './dialog.ts'
import { setupForms } from './options/forms.ts'
import { setupTasks } from './options/tasks.ts'
import { alertText, click, el, fail, input, message, set } from './options/ui.ts'
import './options/guide.ts'
import type { Folder } from './types.ts'

const date = (ms?: number) => (ms ? new Date(ms).toLocaleString('zh-CN') : '尚无记录')
let uid = ''
let cfg: Settings
let available: Folder[] = []
let scopeEdited = false
let tasks: ReturnType<typeof setupTasks>
let showProfiles: ReturnType<typeof setupForms>
let buildAction: 'empty' | 'configure' | 'generate' | 'switch' | 'ready' = 'empty'
let checkingBuild = false
let refreshVersion = 0

const theme = matchMedia('(prefers-color-scheme: dark)')
function syncTheme() {
  document.documentElement.dataset.biliseekTheme = theme.matches ? 'dark' : 'light'
}
theme.addEventListener('change', syncTheme)
syncTheme()

function showTab() {
  const id = location.hash.slice(1)
  const tab = ['models', 'remote', 'backup', 'guide'].includes(id) ? id : 'library'
  for (const section of document.querySelectorAll('section')) section.hidden = section.id !== tab
  for (const link of document.querySelectorAll('nav a')) {
    const active = link.getAttribute('href') === '#' + tab
    link.classList.toggle('active', active)
    if (active) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  window.scrollTo(0, 0)
}
window.addEventListener('hashchange', showTab)
showTab()

function paintFolders(list: Folder[]) {
  available = list
  const node = el('folders')
  node.replaceChildren()
  for (const f of list) {
    const label = document.createElement('label')
    label.className = 'check'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.value = f.id
    box.disabled = input('read').disabled
    box.checked = !cfg.allowed || cfg.allowed.includes(f.id)
    const title = document.createElement('span')
    title.textContent = f.title
    const count = document.createElement('small')
    count.textContent = f.count.toLocaleString()
    label.append(box, title, count)
    node.append(label)
  }
  showSelection()
  showPrimaryAction()
}
function showPrimaryAction() {
  const generate = buildAction === 'generate'
  const read = buildAction === 'empty' && !available.length
  el('read').classList.toggle('primary', read)
  el('sync').classList.toggle('primary', !read && !generate)
  el('build').classList.toggle('primary', generate)
}
const boxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('#folders input'))
function showSelection() {
  const selected = el('folders').querySelectorAll('input:checked').length
  set('selection', available.length ? '已选 ' + selected + ' / ' + available.length : '尚未读取收藏夹')
}
function editSelection() {
  scopeEdited = boxes().some(box => box.checked !== (!cfg.allowed || cfg.allowed.includes(box.value)))
  showSelection()
}
el('folders').addEventListener('change', editSelection)

async function save(changes: Partial<Settings>) {
  await message('save', { config: { ...cfg, ...changes } })
  cfg = await settings(uid)
}
function showCounts(state: Record<string, number>) {
  for (const field of ['count', 'ready', 'invalid', 'trash']) set(field, state[field].toLocaleString())
  const coverage = el('coverage') as HTMLProgressElement
  coverage.max = state.count || 1
  coverage.value = state.ready
  const percent = Math.floor((state.ready * 1000) / coverage.max) / 10
  set('coverageText', state.count ? percent + '%' : '暂无收录')
}
async function refresh() {
  const version = ++refreshVersion
  const [state, latest] = await Promise.all([message('status'), settings(uid)])
  const ids = await Promise.all(latest.profiles.map(modelId))
  if (version !== refreshVersion) return
  cfg = latest
  for (const id of ['debug', 'autoEmbed'] as const) input(id).checked = cfg[id]
  showProfiles(ids)
  showCounts(state)
  set('lastVerify', date(state.verify))
  set('lastFull', date(state.full))
  const location = state.backup?.location
  set('lastBackup', '上次备份 · ' + date(state.backup?.time) + (location ? ' · ' + location : ''))
  set('lastDav', '上次同步 · ' + date(state.dav))
  if (!scopeEdited && (!available.length || state.folders.length)) paintFolders(state.folders)
  const models = new Map<string, string>()
  for (const [i, p] of cfg.profiles.entries()) models.set(ids[i], p.name + ' / ' + p.model)
  const { count, inputs, tokens } = state.estimate
  const switching = !!cfg.selected && !!cfg.active && cfg.active !== cfg.selected
  const configured = models.has(cfg.selected)
  const ready = configured && !!state.count && !count && cfg.active === cfg.selected
  if (!state.count) buildAction = 'empty'
  else if (!configured) buildAction = 'configure'
  else if (ready) buildAction = 'ready'
  else buildAction = count ? 'generate' : 'switch'
  set('activeModel', '检索中 · ' + (models.get(cfg.active) || '原配置已移除'))
  el('activeModel').hidden = !switching
  set('modelLabel', switching ? '待切换' : '所选模型')
  set('modelName', models.get(cfg.selected) || '尚未选择模型')
  set('build', {
    empty: '请先同步收藏',
    configure: '配置向量模型',
    ready: '向量已就绪',
    generate: '生成向量',
    switch: '切换到当前模型',
  }[buildAction])
  showPrimaryAction()
  set('pendingCount', count.toLocaleString() + ' 条')
  set('inputCount', inputs.toLocaleString() + ' 段')
  set('tokenCount', '约 ' + tokens.toLocaleString() + ' Token')
  const node = el('indexes')
  node.replaceChildren()
  if (!state.indexes.length) node.append('暂无索引')
  for (const index of state.indexes) {
    const row = document.createElement('div')
    const remove = document.createElement('button')
    remove.textContent = '删除本地索引'
    remove.onclick = async () => {
      const confirmed = await ask({
        title: '删除本地索引？',
        message: '将移除「' + (models.get(index.id) || index.id.slice(0, 12)) +
          '」的 ' + index.size + ' 条本地向量。远端已有的向量可能在下次 WebDAV 同步时恢复。',
        confirmLabel: '删除本地索引',
        danger: true,
      })
      if (confirmed) await tasks.run('delete', index.id).catch(fail)
    }
    row.append(
      (models.get(index.id) ?? index.id.slice(0, 12)) +
        ' · ' +
        index.size +
        ' 条 · ' +
        index.dim +
        ' 维 · ' +
        (index.bytes / 1048576).toFixed(1) +
        ' MiB',
      remove
    )
    node.append(row)
  }
  tasks.lockControls(true)
}

async function sync(action: 'increment' | 'full') {
  const ids = boxes()
    .filter((box) => box.checked)
    .map((box) => box.value)
  if (available.length && !ids.length) throw new Error('请至少勾选一个收藏夹')
  await save({ allowed: ids.length === available.length ? null : ids })
  scopeEdited = false
  await tasks.run(action)
}
click('read', async () => {
  const list = await message<Folder[]>('folders')
  scopeEdited = false
  paintFolders(list)
})
for (const id of ['all', 'none'])
  click(id, () => {
    for (const box of boxes()) box.checked = id === 'all'
    editSelection()
  })
click('sync', () => sync('increment'))
click('full', () => sync('full'))

click('build', async () => {
  if (input('build').disabled) return
  if (buildAction === 'configure') {
    location.hash = 'models'
    return
  }
  const model = cfg.selected
  checkingBuild = true
  input('build').disabled = true
  const state = await message('status').finally(() => {
    checkingBuild = false
    tasks.lockControls(true)
  })
  if (input('build').disabled || cfg.selected !== model) return
  if (!state.count) throw new Error('请先读取并同步收藏')
  const { count, inputs, tokens } = state.estimate
  const question = count
    ? '将向模型服务发送 ' +
      count +
      ' 条收藏的标题及清洗后简介，约 ' +
      inputs +
      ' 段、' +
      tokens +
      ' Token。首次调用可能收费，确认开始？'
    : '已全部向量化，切换到当前模型？'
  const confirmed = await ask({
    title: count ? '确认生成向量？' : '确认切换检索模型？',
    message: el('modelName').textContent + '\n' + question,
    confirmLabel: count ? '生成向量' : '切换模型',
  })
  if (confirmed) await tasks.run('build', model)
})

for (const key of ['autoEmbed', 'debug'] as const)
  input(key).onchange = async () => {
    try {
      await save({ [key]: input(key).checked })
      alertText('已保存')
    } catch (e) {
      input(key).checked = cfg[key]
      fail(e)
    }
  }
click('export', async () => {
  input('export').disabled = true
  set('exportStatus', '正在生成备份…')
  try {
    const { location } = await message<{ location: string }>('exportBackup')
    set('exportStatus', '已导出至 ' + location)
  } catch (error) {
    set('exportStatus', '导出失败 · ' + (error instanceof Error ? error.message : String(error)))
    throw error
  } finally {
    input('export').disabled = false
  }
})
click('restore', () => el('file').click())
input('file').onchange = async () => {
  const file = input('file').files?.[0]
  input('file').value = ''
  if (!file || !await ask({
    title: '恢复本地备份？',
    message: '将用「' + file.name + '」替换当前账号的本地索引。建议先导出当前数据。',
    confirmLabel: '替换本地索引',
    danger: true,
  })) return
  try {
    await put('import:' + uid, file)
    await tasks.run('import')
  } catch (e) {
    fail(e)
  }
}
click('backupNow', () => tasks.run('backup'))
click('dav', () => {
  if (el('davForm').hasAttribute('data-dirty')) {
    set('davStatus', '请先保存 WebDAV 设置，再同步。')
    el('davStatus').classList.add('error')
    return
  }
  return tasks.run('dav')
})

set('version', 'BiliSeek　v' + chrome.runtime.getManifest().version)
const accountSections = document.querySelectorAll<HTMLElement>('main section:not(#guide)')
for (const section of accountSections) section.inert = true
async function open() {
  uid = (await message('open')).uid
  cfg = await settings(uid)
  set('account', 'UID ' + uid)
  const link = el('space') as HTMLAnchorElement
  link.href = 'https://space.bilibili.com/' + uid + '/favlist'
  link.textContent = '打开我的收藏夹 ↗'
  const canBuild = () => !checkingBuild && buildAction !== 'empty' && buildAction !== 'ready'
  tasks = setupTasks(uid, refresh, canBuild, () => cfg.selected)
  showProfiles = setupForms(() => cfg, save, refresh)
  await Promise.all([refresh(), tasks.checkTasks()])
  for (const section of accountSections) section.inert = false
}
open().catch((e) => {
  set('account', '账号未连接')
  for (const section of accountSections)
    for (const node of section.querySelectorAll<HTMLInputElement>('input,button,select')) node.disabled = true
  alertText('请先登录 B 站，再刷新本页。' + (e instanceof Error ? e.message : String(e)), true)
})
