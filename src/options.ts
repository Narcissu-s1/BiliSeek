import { base, blankProfile, modelId, settings, type Profile, type Settings } from './config.ts'
import { loadSnapshot, put } from './db.ts'
import { exportBackup } from './archive.ts'
import { parseQuery } from './search.ts'
import type { Folder } from './types.ts'

const el = (id: string) => document.getElementById(id)!
const input = (id: string) => el(id) as HTMLInputElement
const value = (id: string) => input(id).value.trim()
const set = (id: string, text: string | number) => {
  el(id).textContent = String(text)
}
const date = (ms?: number) => (ms ? new Date(ms).toLocaleString('zh-CN') : '尚无记录')
let uid = '',
  cfg: Settings,
  selected = -1,
  available: Folder[] = []
let current: { action: string; model: string; state: string; message: string } | undefined
let timer = 0
let busy = false
let cleanToken = ''
let cleanPhase: 'preview' | 'execute' | 'watch' | '' = ''
let stoppingClean = false
let cleanPoll = 0

async function message<T = any>(type: string, params: Record<string, unknown> = {}): Promise<T> {
  const reply = await chrome.runtime.sendMessage({ type, uid, ...params })
  if (!reply || reply.error) throw new Error(reply?.error || '后台未响应，请刷新后重试')
  return reply
}

function alertText(msg: string, error = false) {
  set('alert', msg)
  el('alert').hidden = !msg
  el('alert').classList.toggle('error', error)
  clearTimeout(timer)
  if (!error) timer = window.setTimeout(() => (el('alert').hidden = true), 4800)
}
function fail(e: unknown) {
  alertText(e instanceof Error ? e.message : String(e), true)
}
function click(id: string, fn: () => Promise<unknown> | void) {
  el(id).onclick = () => {
    Promise.resolve().then(fn).catch(fail)
  }
}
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

const practice = input('guide-text')
const examples = document.querySelectorAll<HTMLButtonElement>('#guide [data-query]')
function explainQuery() {
  const text = practice.value.trim()
  const { terms, must, exclude } = parseQuery(text)
  set('guide-positive', terms.join('、') || (exclude.length ? '仅排除指定词' : '—'))
  set('guide-must', must.join('、') || '无')
  set('guide-exclude', exclude.join('、') || '无')
  for (const button of examples) button.setAttribute('aria-pressed', String(button.textContent?.trim() === text))
  input('guide-copy').disabled = !terms.length && !exclude.length
  set('guide-note', '')
}
for (const button of examples) {
  button.onclick = () => {
    practice.value = button.textContent!.trim()
    explainQuery()
  }
}
practice.oninput = explainQuery
practice.value = examples[0].textContent!.trim()
explainQuery()
click('guide-copy', async () => {
  try {
    await navigator.clipboard.writeText(practice.value.trim())
    set('guide-note', '已复制。去收藏页打开「增强搜索」，粘贴后按回车。')
  } catch {
    practice.select()
    set('guide-note', '搜索词已选中，请按 Ctrl + C 复制。')
  }
})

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
    box.checked = !cfg.allowed || cfg.allowed.includes(f.id)
    const title = document.createElement('span')
    title.textContent = f.title
    const count = document.createElement('small')
    count.textContent = f.count.toLocaleString()
    label.append(box, title, count)
    node.append(label)
  }
  showSelection()
}
const boxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('#folders input'))
function showSelection() {
  const selected = el('folders').querySelectorAll('input:checked').length
  set('selection', available.length ? '已选 ' + selected + ' / ' + available.length : '尚未读取收藏夹')
}
el('folders').addEventListener('change', showSelection)
function edit(index: number) {
  selected = index
  const p = cfg.profiles[index] ?? blankProfile
  for (const field of Object.keys(blankProfile) as (keyof Profile)[]) input(field).value = String(p[field])
  el('remove').hidden = index < 0
  input('profiles').value = String(index)
}
async function showProfiles() {
  const node = el('profiles')
  node.replaceChildren(new Option('新建模型配置', '-1'))
  let index = -1
  for (const [i, p] of cfg.profiles.entries()) {
    const id = await modelId(p)
    if (id === cfg.selected) index = i
    node.append(new Option(p.name + ' · ' + p.model + (id === cfg.active ? ' （检索中）' : ''), String(i)))
  }
  edit(index)
}
async function permit(raw: string) {
  const u = new URL(base(raw))
  const ok = await chrome.permissions.request({ origins: [u.protocol + '//' + u.hostname + '/*'] })
  if (!ok) throw new Error('未获得服务地址访问权限，设置未保存')
}
async function save() {
  try {
    await message('save', { config: cfg })
  } finally {
    cfg = await settings(uid)
  }
}
function drawJob(job: typeof current, running = false) {
  current = job
  busy = running
  drawActions()
  set('task', job?.message || '暂无任务')
  el('task').classList.toggle('error', job?.state === 'failed')
}
function drawActions() {
  const running = busy || !!cleanPhase
  const job = current
  const resumable = job && ['increment', 'verify', 'full', 'build'].includes(job.action)
  el('pause').hidden = !!cleanPhase || !running || !resumable
  el('resume').hidden = !!(running || !resumable || job?.state === 'done')
  for (const id of [
    'sync',
    'full',
    'build',
    'backupNow',
    'dav',
    'restore',
    'saveProfile',
    'saveBackup',
    'saveDav',
    'remove',
    'debug',
    'autoEmbed',
    'cleanPreview',
    'cleanExecute',
  ])
    input(id).disabled = running
  set('cleanPreview', cleanToken ? '重新预览' : '预览失效收藏')
  el('cleanExecute').hidden = !cleanToken
  el('cleanCancel').hidden = !cleanPhase && !cleanToken
  input('cleanCancel').disabled = stoppingClean
  set('cleanCancel', cleanPhase === 'preview' ? '取消预览' : cleanToken ? '取消' : '停止后续操作')
}
function cleanReport(text: string, error = false) {
  set('cleanReport', text)
  el('cleanReport').hidden = !text
  el('cleanReport').classList.toggle('error', error)
  el('cleanReport').scrollTop = 0
}
async function watchClean() {
  const poll = cleanPoll
  try {
    const progress = await message<{ busy: boolean; message: string }>('cleanProgress')
    if (poll !== cleanPoll) return
    if (progress.busy) {
      cleanPhase ||= 'watch'
      if (!stoppingClean) cleanReport(progress.message)
    } else if (cleanPhase === 'watch') {
      cleanPhase = ''
      stoppingClean = false
      cleanReport(progress.message || '任务已结束，请重新预览以核对站内收藏。')
    }
    drawActions()
    if (cleanPhase) cleanPoll = window.setTimeout(watchClean, 900)
  } catch (e) {
    if (cleanPhase === 'watch') {
      cleanPhase = ''
      drawActions()
    }
    fail(e)
  }
}
async function clean(execute: boolean) {
  if (busy || cleanPhase || (execute && !cleanToken)) return
  const token = cleanToken
  cleanToken = ''
  cleanPhase = execute ? 'execute' : 'preview'
  drawActions()
  cleanReport(execute ? '正在清理失效收藏…' : '正在检查所有收藏夹…')
  cleanPoll = window.setTimeout(watchClean, 900)
  try {
    if (execute) {
      const { done, failed, skipped } = await message<{
        done: string[]
        failed: string[]
        skipped: string[]
      }>('cleanExecute', { token })
      cleanReport(
        [
          `已清理 ${done.length} 个收藏夹 · 失败或结果不确定 ${failed.length} 个 · 跳过 ${skipped.length} 个`,
          'B 站不返回实际取消的条数。失败或结果不确定的操作不会自动重试。',
          ...failed.map((reason) => '失败或结果不确定 · ' + reason),
          ...(skipped.length > 5
            ? [`已跳过 ${skipped.length} 个收藏夹，未向这些夹提交清理请求。`]
            : skipped.map((reason) => '跳过 · ' + reason)),
          ...done.map((title) => '已清理 · ' + title),
        ].join('\n'),
        !!failed.length
      )
      try {
        showCounts(await message('status'))
      } catch (e) {
        fail(e)
      }
    } else {
      const preview = await message<{ token: string; folders: Folder[]; skipped: string[] }>('cleanPreview')
      if (stoppingClean) return cleanReport('已取消预览。')
      const folders = preview.folders
      if (folders.length) cleanToken = preview.token
      cleanReport(
        [
          folders.length
            ? `确认清理以下 ${folders.length} 个收藏夹？站内操作不可撤销。`
            : '没有可清理的非空收藏夹。',
          ...(folders.length
            ? ['下方为本地已知失效数的估计值。显示 0 条的收藏夹也会清理，实际以 B 站判定为准。']
            : []),
          ...folders.map((f) => `${f.title} · 约 ${f.count} 条`),
          ...preview.skipped.map((reason) => '跳过 · ' + reason),
        ].join('\n')
      )
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    cleanReport(execute ? reason + '。请重新预览核对结果，插件不会自动重试。' : reason, true)
  } finally {
    clearTimeout(cleanPoll)
    cleanPoll = 0
    cleanPhase = ''
    stoppingClean = false
    drawActions()
  }
}
click('cleanPreview', () => clean(false))
click('cleanExecute', () => clean(true))
click('cleanCancel', async () => {
  if (!cleanPhase) {
    cleanToken = ''
    drawActions()
    await message('cleanCancel')
    return cleanReport('')
  }
  stoppingClean = true
  drawActions()
  cleanReport('正在停止，已发出的请求可能仍会完成。')
  try {
    await message('cleanCancel')
  } catch (e) {
    stoppingClean = false
    drawActions()
    fail(e)
  }
})
function showCounts(state: Record<string, number>) {
  for (const field of ['count', 'ready', 'invalid', 'trash']) set(field, state[field].toLocaleString())
  const coverage = el('coverage') as HTMLProgressElement
  coverage.max = state.count || 1
  coverage.value = state.ready
  const percent = Math.floor((state.ready * 1000) / coverage.max) / 10
  set('coverageText', state.count ? percent + '%' : '暂无收录')
}
async function refresh() {
  const state = await message('status')
  cfg = await settings(uid)
  showCounts(state)
  set('lastVerify', date(state.verify))
  set('lastFull', date(state.full))
  const location = state.backup?.location
  set('lastBackup', '上次备份 · ' + date(state.backup?.time) + (location ? ' · ' + location : ''))
  set('lastDav', '上次同步 · ' + date(state.dav))
  if (!available.length || state.folders.length) paintFolders(state.folders)
  const models = new Map<string, string>()
  for (const p of cfg.profiles) models.set(await modelId(p), p.name + ' / ' + p.model)
  const { count, inputs, tokens } = state.estimate
  set('modelName', models.get(cfg.selected) || '尚未选择模型')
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
    remove.onclick = () => {
      if (confirm('确定删除此模型的本地向量？远端已有的向量可能在下次 WebDAV 同步时恢复。'))
        void run('delete', index.id).catch(fail)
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
  const check = await message('job')
  drawJob(check.job, check.busy)
  if (!check.busy) await showProfiles()
  if (check.busy) watch()
}
let polling = 0
function watch() {
  clearTimeout(polling)
  polling = window.setTimeout(async () => {
    try {
      const state = await message('job')
      drawJob(state.job, state.busy)
      if (state.busy) watch()
      else await refresh()
    } catch (e) {
      fail(e)
    }
  }, 900)
}
async function run(action: string, model = '', resume = false) {
  if (busy || cleanPhase) throw new Error('已有任务在运行')
  drawJob({ state: 'running', message: '准备中', action, model }, true)
  alertText('任务已开始，可在「收藏与索引」查看进度')
  watch()
  try {
    const job = await message('run', { action, model, resume })
    alertText(job.message, job.state === 'failed')
  } finally {
    clearTimeout(polling)
    await refresh()
  }
}
async function sync(action: 'increment' | 'full') {
  const ids = boxes()
    .filter((box) => box.checked)
    .map((box) => box.value)
  if (available.length && !ids.length) throw new Error('请至少勾选一个收藏夹')
  cfg.allowed = ids.length === available.length ? null : ids
  await save()
  await run(action)
}
click('read', async () => paintFolders(await message('folders')))
for (const id of ['all', 'none'])
  click(id, () => {
    for (const box of boxes()) box.checked = id === 'all'
    showSelection()
  })
click('sync', () => sync('increment'))
click('full', () => sync('full'))
click('pause', () => message('pause'))
click('resume', async () => {
  if (current?.action === 'build' && current.model !== cfg.selected)
    throw new Error('模型已更换，请重新确认生成')
  if (current) await run(current.action, current.model, true)
})
click('build', async () => {
  if (!cfg.selected) {
    location.hash = 'models'
    throw new Error('请先保存模型配置')
  }
  const state = await message('status')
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
  if (confirm(question)) await run('build', cfg.selected)
})
input('profiles').onchange = () => edit(Number(value('profiles')))
click('new', () => edit(-1))
click('saveProfile', async () => {
  if (!value('model') || !value('url')) throw new Error('请填写模型名称和 Base URL')
  for (const field of ['batch', 'concurrency', 'rpm'])
    if (!value(field) || !input(field).reportValidity()) return
  await permit(value('url'))
  const p: Profile = {
    name: value('name') || value('model'),
    url: base(value('url')),
    key: value('key'),
    model: value('model'),
    batch: +value('batch'),
    concurrency: +value('concurrency'),
    rpm: +value('rpm'),
  }
  const id = await modelId(p)
  const ids = await Promise.all(cfg.profiles.map(modelId))
  let i = ids.indexOf(id)
  if (i < 0) i = cfg.profiles.length
  cfg.profiles[i] = p
  cfg.selected = id
  await save()
  await showProfiles()
  await refresh()
  alertText('已保存。回到「收藏与索引」确认生成或切换向量。')
})
click('remove', async () => {
  if (selected < 0 || !confirm('移除本机这套接口配置？已保存的文档向量将保留。')) return
  const [p] = cfg.profiles.splice(selected, 1)
  if ((await modelId(p)) === cfg.selected) cfg.selected = ''
  await save()
  await showProfiles()
  await refresh()
})
for (const key of ['autoEmbed', 'debug'] as const)
  input(key).onchange = async () => {
    cfg[key] = input(key).checked
    try {
      await save()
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
    const location = await exportBackup(await loadSnapshot(uid))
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
  if (!file || !confirm('用所选备份替换当前账号本地索引？建议先导出当前数据。')) return
  try {
    await put('import:' + uid, file)
    await run('import')
  } catch (e) {
    fail(e)
  }
}
click('saveBackup', async () => {
  if (!input('days').reportValidity() || !value('days')) throw new Error('请填写 1～365 天')
  cfg.autoBackup = input('autoBackup').checked
  cfg.days = +value('days')
  await save()
  alertText('已保存备份设置')
})
click('backupNow', () => run('backup'))
click('saveDav', async () => {
  const on = input('davOn').checked
  if (on) await permit(value('davUrl'))
  cfg.davOn = on
  cfg.dav = { url: value('davUrl'), username: value('username'), password: input('password').value }
  await save()
  alertText('已保存 WebDAV 设置')
})
click('dav', () => run('dav'))

async function open() {
  uid = (await message('open')).uid
  cfg = await settings(uid)
  set('account', 'UID ' + uid)
  const link = el('space') as HTMLAnchorElement
  link.href = 'https://space.bilibili.com/' + uid + '/favlist'
  link.textContent = '打开我的收藏夹 ↗'
  for (const id of ['debug', 'autoEmbed', 'davOn', 'autoBackup'] as const) input(id).checked = cfg[id]
  input('davUrl').value = cfg.dav.url
  input('username').value = cfg.dav.username
  input('password').value = cfg.dav.password
  input('days').value = String(cfg.days)
  await showProfiles()
  await refresh()
  await watchClean()
}
open().catch((e) => {
  set('account', '账号未连接')
  for (const node of document.querySelectorAll<HTMLInputElement>('main input,main button,main select'))
    if (!node.closest('#guide')) node.disabled = true
  alertText('请先登录 B 站，再刷新本页。' + (e instanceof Error ? e.message : String(e)), true)
})
