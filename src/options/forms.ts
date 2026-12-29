import { base, blankProfile, modelId, type Profile, type Settings } from '../config.ts'
import { testDav } from '../dav-client.ts'
import { ask } from '../dialog.ts'
import { embed } from '../embedding.ts'
import { click, el, input, set, value } from './ui.ts'

async function permit(raw: string) {
  if (!raw) throw new Error('请填写服务地址')
  const url = new URL(base(raw))
  const ok = await chrome.permissions.request({ origins: [url.protocol + '//' + url.hostname + '/*'] })
  if (!ok) throw new Error('未获得服务地址访问权限，请重新授权')
}

function reveal(button: string, field: string, visible: boolean) {
  input(field).type = visible ? 'text' : 'password'
  el(button).setAttribute('aria-pressed', String(visible))
  set(button, visible ? '隐藏' : '显示')
}

function configureForm(name: string, submit: () => Promise<string>, test?: () => Promise<string>) {
  const form = el(name + 'Form') as HTMLFormElement
  const status = el(name + 'Status')
  const fields = Array.from(form.querySelectorAll('input'))
  const values = () => fields.map(field => field.type === 'checkbox' ? field.checked : field.value)
  let original = values()
  function reset() {
    original = values()
    form.removeAttribute('data-dirty')
    status.textContent = ''
  }
  form.oninput = () => {
    form.toggleAttribute('data-dirty', values().some((item, i) => item !== original[i]))
    status.textContent = ''
  }
  form.addEventListener('invalid', event => {
    const field = event.target as HTMLInputElement
    const details = field.closest('details')
    if (details) details.open = true
    status.textContent = (field.labels?.[0]?.textContent?.trim() || '输入值') + ' · ' + field.validationMessage
    status.classList.add('error')
  }, true)
  async function perform(button: HTMLButtonElement, action: () => Promise<string>) {
    if (button.disabled || button.hasAttribute('aria-busy')) return
    const card = form.closest('article')!
    card.inert = true
    button.setAttribute('aria-busy', 'true')
    status.classList.remove('error')
    status.textContent = action === test ? '正在测试连接…' : '正在保存…'
    try {
      const result = await action()
      if (action === submit && result) reset()
      status.textContent = result
    } catch (e) {
      status.classList.add('error')
      status.textContent = e instanceof Error ? e.message : String(e)
    } finally {
      button.removeAttribute('aria-busy')
      card.inert = false
    }
  }
  form.onsubmit = event => {
    event.preventDefault()
    void perform(form.querySelector('button.primary')!, submit)
  }
  if (test) {
    const button = form.querySelector<HTMLButtonElement>('button[id^="test"]')!
    button.onclick = () => {
      if (form.reportValidity()) void perform(button, test)
    }
  }
  return { reset, dirty: () => form.hasAttribute('data-dirty') }
}

function readProfile(): Profile {
  if (!value('model')) throw new Error('请填写模型名称')
  return {
    name: value('name') || value('model'),
    url: base(value('url')),
    key: value('key'),
    model: value('model'),
    batch: +value('batch'),
    concurrency: +value('concurrency'),
    rpm: +value('rpm'),
  }
}

function readDav() {
  return { url: value('davUrl'), username: value('username'), password: input('password').value }
}

export function setupForms(
  config: () => Settings,
  save: (changes: Partial<Settings>) => Promise<void>,
  refresh: () => Promise<void>
) {
  let selected = -1
  const profile = configureForm('profile', async () => {
    const next = readProfile()
    await permit(next.url)
    const cfg = config()
    const profiles = cfg.profiles.slice()
    const id = await modelId(next)
    const ids = await Promise.all(profiles.map(modelId))
    const conflict = ids.indexOf(id)
    if (conflict >= 0 && conflict !== selected) {
      const confirmed = await ask({
        title: '相同的模型已存在',
        message: '将用表单内容覆盖「' + profiles[conflict].name + '」的配置和密钥。' +
          (selected >= 0 ? '当前编辑的配置会合并到该项。' : '') + '本地向量会保留。',
        confirmLabel: '覆盖并选用',
        danger: true,
      })
      if (!confirmed) return ''
      profiles[conflict] = next
      if (selected >= 0) profiles.splice(selected, 1)
    } else if (selected >= 0) profiles[selected] = next
    else profiles.push(next)
    await save({ profiles, selected: id })
    profile.reset()
    await refresh()
    return '已保存。回到「收藏与索引」确认生成或切换向量。'
  }, async () => {
    const next = readProfile()
    await permit(next.url)
    const [result] = await embed(next, ['测试'], undefined, 0)
    return '连接成功 · ' + result.length + ' 维'
  })
  const backup = configureForm('backup', async () => {
    await save({ autoBackup: input('autoBackup').checked, days: +value('days') })
    return '已保存备份设置'
  })
  const dav = configureForm('dav', async () => {
    const davOn = input('davOn').checked
    const details = readDav()
    if (davOn) await permit(details.url)
    await save({ davOn, dav: details })
    return '已保存 WebDAV 设置'
  }, async () => {
    const details = readDav()
    await permit(details.url)
    await testDav(details)
    return '连接成功 · 可以读取 WebDAV 目录'
  })
  click('showKey', () => reveal('showKey', 'key', input('key').type === 'password'))
  click('showPassword', () => reveal('showPassword', 'password', input('password').type === 'password'))
  window.addEventListener('beforeunload', event => {
    if (!document.querySelector('form[data-dirty]')) return
    event.preventDefault()
    event.returnValue = true
  })

  function edit(index: number) {
    selected = index
    const p = config().profiles[index] ?? blankProfile
    for (const field of Object.keys(blankProfile) as (keyof Profile)[]) input(field).value = String(p[field])
    reveal('showKey', 'key', false)
    el('remove').hidden = index < 0
    input('profiles').value = String(index)
    profile.reset()
  }
  async function choose(index: number) {
    input('profiles').value = String(selected)
    if (profile.dirty() && !await ask({
      title: '放弃未保存的修改？',
      message: '切换配置后，当前填写的内容将被替换。',
      confirmLabel: '放弃修改',
      danger: true,
    })) return
    edit(index)
  }
  input('profiles').onchange = () => choose(Number(value('profiles')))
  click('new', () => choose(-1))
  click('remove', async () => {
    if (selected < 0 || !await ask({
      title: '移除模型配置？',
      message: '移除「' + config().profiles[selected].name + '」及其密钥和未保存的修改。已生成的文档向量将保留。',
      confirmLabel: '移除配置',
      danger: true,
    })) return
    const cfg = config()
    const profiles = cfg.profiles.slice()
    const [removed] = profiles.splice(selected, 1)
    await save({ profiles, selected: (await modelId(removed)) === cfg.selected ? '' : cfg.selected })
    profile.reset()
    await refresh()
  })

  const cfg = config()
  input('autoBackup').checked = cfg.autoBackup
  input('days').value = String(cfg.days)
  backup.reset()
  input('davOn').checked = cfg.davOn
  input('davUrl').value = cfg.dav.url
  input('username').value = cfg.dav.username
  input('password').value = cfg.dav.password
  dav.reset()
  return function showProfiles(ids: string[]) {
    if (profile.dirty()) return
    const cfg = config()
    const node = el('profiles')
    node.replaceChildren(new Option('新建模型配置', '-1'))
    for (const [i, p] of cfg.profiles.entries()) {
      const title = p.name + ' · ' + p.model + (ids[i] === cfg.active ? ' （检索中）' : '')
      node.append(new Option(title, String(i)))
    }
    edit(ids.indexOf(cfg.selected))
  }
}
