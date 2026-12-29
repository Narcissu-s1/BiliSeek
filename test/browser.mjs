// 真实加载扩展，替换测试进程中后台的 HTTP 边界。使用全新临时配置，不读取个人数据。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { SearchEngine } from '../src/search.ts'

const extension = resolve(import.meta.dirname, '../extension')
assert.ok(existsSync(join(extension, 'manifest.json')), '请先运行 npm run build')
const profileDir = mkdtempSync(join(tmpdir(), 'biliseek-e2e-'))
// CDP 的 allow 会接管文件名。使用临时配置的真实下载目录，确认文件直接落在下载根目录。
const downloads = join(profileDir, 'downloads')
mkdirSync(join(profileDir, 'Default'))
mkdirSync(downloads)
writeFileSync(join(profileDir, 'Default', 'Preferences'), JSON.stringify({
  download: { default_directory: downloads, prompt_for_download: false },
}))
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const executablePath = process.env.CHROME_PATH || (existsSync(edge) ? edge : undefined)
const ctx = await chromium.launchPersistentContext(profileDir, {
  executablePath,
  headless: true,
  ignoreDefaultArgs: ['--disable-extensions', '--headless'],
  args: [
    '--headless=new',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--no-first-run',
    '--disable-extensions-except=' + extension,
    '--load-extension=' + extension,
    '--host-resolver-rules=MAP * ~NOTFOUND',
    '--proxy-server=http://127.0.0.1:1',
  ],
})

const favHeader = `<!doctype html><meta charset="utf-8">
<section class="fav-list-main">
  <div class="fav-list-header">
    <div class="fav-list-header-filter__right">
      <div class="vui_input fav-list-header-filter__search">
        <input class="fav-list-header-filter__search" placeholder="请输入关键词">
        <span class="vui_input__suffix">搜索</span>
      </div>
    </div>
  </div>
  <div class="items">原列表</div>
</section>`

// 此函数完全在测试配置的扩展 Service Worker 内运行。未知地址一律报错。
function installFixtures() {
  const intro = '甲'.repeat(255)
  const state = (globalThis.fixture = {
    uid: 99887766,
    calls: [],
    views: 0,
    changed: false,
    failApi: false,
    missingPage: false,
    contentPages: 0,
    idLists: 0,
  })
  function row(id, title, desc = '', invalid = false) {
    return {
      id,
      bvid: 'BV' + String(id).padStart(10, '0'),
      title,
      intro: desc,
      type: 2,
      attr: +invalid,
      cover: '',
      upper: { name: '排除作者' },
      duration: 124,
      fav_time: 1700000000 + id,
    }
  }
  const main = [
    row(1, '声呐教程', intro),
    row(2, '规划教程', '路径求解'),
    row(3, '下架前的原始标题', '归档的历史介绍'),
    row(4, '即将取消收藏'),
    ...Array.from({ length: 30 }, (_, i) => row(i + 5, '绘画教程 ' + i)),
  ]
  globalThis.fetch = async (raw, options = {}) => {
    const url = new URL(raw)
    if (url.href === 'https://model.invalid/v1/embeddings') {
      const { input, model } = JSON.parse(options.body)
      state.calls.push({ input, model })
      if (state.holdModel) await new Promise((resolve) => { globalThis.resumeModel = resolve })
      if (state.failApi) return new Response(null, { status: 401 })
      const data = input.map((s, index) => ({
        index,
        embedding: /水下声音定位|声呐/.test(s) ? [1, 0, 0] : /规划/.test(s) ? [0, 1, 0] : [0, 0, 1],
      }))
      if (state.dimension) for (const row of data) row.embedding.push(...Array(state.dimension - 3).fill(0))
      return Response.json({ data: data.reverse() })
    }
    if (url.hostname !== 'api.bilibili.com') throw new Error('未模拟的地址 ' + url.href)
    const folders = {
      11: state.changed ? [...main.slice(0, 2), row(3, '已失效视频', '', true), ...main.slice(4)] : main,
      22: [main[0]],
    }
    const ok = (data) => Response.json({ code: 0, data })
    const id = Number(url.searchParams.get('media_id'))
    switch (url.pathname) {
      case '/x/web-interface/nav':
        if (state.holdNav) {
          globalThis.navStarted()
          await globalThis.navGate
        }
        return ok({ isLogin: !!state.uid, mid: state.uid })
      case '/x/v3/fav/folder/created/list-all':
        return ok({
          count: 2,
          list: Object.entries(folders).map(([key, items]) => ({
            id: +key,
            title: '排除夹名' + key,
            media_count: items.length,
          })),
        })
      case '/x/v3/fav/resource/ids':
        state.idLists++
        return ok(folders[id].map(({ id, type, bvid }) => ({ id, type, bvid })))
      case '/x/v3/fav/resource/list': {
        state.contentPages++
        const size = Math.min(20, Number(url.searchParams.get('ps')))
        const end = Number(url.searchParams.get('pn')) * size
        const items = folders[id]
        const medias = state.missingPage && end > size ? [] : items.slice(end - size, end)
        return ok({
          info: { id, mid: state.uid, media_count: items.length },
          medias,
          has_more: items.length > end,
        })
      }
      case '/x/web-interface/archive/desc':
        state.views++
        return ok(intro + '阵列定位预处理')
      case '/x/web-interface/view':
        state.views++
        return ok({ desc: intro + '阵列定位预处理', bvid: main[0].bvid })
      default:
        throw new Error('未模拟的接口 ' + url.pathname)
    }
  }
}

try {
  ctx.setDefaultTimeout(8000)
  const worker =
    ctx.serviceWorkers().find((sw) => sw.url().endsWith('/background.js')) ??
    (await ctx.waitForEvent('serviceworker', (sw) => sw.url().endsWith('/background.js')))
  await worker.evaluate(installFixtures)
  const state = () => worker.evaluate(() => globalThis.fixture)
  const change = (patch) => worker.evaluate((p) => Object.assign(globalThis.fixture, p), patch)
  const uid = String((await state()).uid)
  const errors = []
  ctx.on('weberror', (error) => errors.push(error.error().message))
  const settings = ctx.pages()[0] || (await ctx.newPage())
  await settings.goto(new URL('options.html', worker.url()).href)
  const message = (data) =>
    settings.evaluate((payload) => chrome.runtime.sendMessage(payload), { uid, ...data })
  const send = async (data) => {
    const result = await message(data)
    assert.ok(result && !result.error, result?.error || '无返回值 ' + data.type)
    return result
  }
  const profile = {
    url: 'https://model.invalid/v1',
    model: 'demo',
    key: 'dummy',
    name: '示例',
    batch: 128,
    concurrency: 1,
    rpm: 120,
  }
  const model = createHash('sha256')
    .update(profile.url + '\n' + profile.model)
    .digest('hex')
  const config = {
    profiles: [profile],
    selected: model,
    active: '',
    confirmed: [],
    allowed: null,
    debug: true,
    autoEmbed: false,
    davOn: false,
    dav: { url: '', username: '', password: '' },
    autoBackup: false,
    directory: true, // 模拟升级前选择过自选目录的账号。
    days: 7,
  }
  const run = async (action, resume = false) => {
    const job = await send({ type: 'run', action, model, resume })
    assert.equal(job.state, 'done', job.message)
  }
  const search = (text, overrides = {}) =>
    send({
      type: 'search',
      request: {
        text,
        mode: 'keyword',
        folders: [],
        status: 'active',
        limit: 30,
        offset: 0,
        looseness: 50,
        debug: true,
        ...overrides,
      },
    })
  assert.equal((await send({ type: 'open' })).uid, uid)
  await send({ type: 'save', config })
  await settings.reload()
  await settings.locator('#account').filter({ hasText: uid }).waitFor()
  await settings.click('#library a[href="#guide"]')
  await settings.waitForSelector('nav a.active[href="#guide"]')
  assert.equal(await settings.locator('#guide h2').first().textContent(), '检索原理')
  assert.equal(await settings.textContent('#guide-positive'), '日本历史、日本、历史')
  assert.equal(await settings.textContent('#guide-must'), '无')
  const [title, intro] = await settings.locator('.guide-video > div').evaluateAll((rows) =>
    rows.map((row) => row.textContent.slice(row.querySelector('span').textContent.length))
  )
  const exampleEngine = new SearchEngine([{ title, intro, bvid: 'BV1', status: 'active', folders: [] }])
  const examples = settings.locator('.guide-examples > div')
  assert.equal(await examples.count(), 7)
  for (const row of await examples.all()) {
    const text = await row.locator('button').textContent()
    const result = exampleEngine.search({ text, mode: 'keyword', status: 'active', folders: [], offset: 0, limit: 1 })
    assert.equal(await row.locator('b').textContent(), result.total ? '能搜到' : '搜不到', text)
  }
  if (process.env.CAPTURE_DIR) {
    await settings.screenshot({ path: join(process.env.CAPTURE_DIR, 'guide.png'), fullPage: true })
    const original = settings.viewportSize()
    await settings.setViewportSize({ width: 390, height: 844 })
    await settings.emulateMedia({ colorScheme: 'dark' })
    await settings.screenshot({ path: join(process.env.CAPTURE_DIR, 'guide-dark.png'), fullPage: true })
    assert.ok(await settings.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await settings.setViewportSize(original)
    await settings.emulateMedia({ colorScheme: 'light' })
  }
  await settings.getByRole('button', { name: '"日本" "历史" -旅游', exact: true }).click()
  assert.equal(await settings.textContent('#guide-must'), '日本、历史')
  assert.equal(await settings.textContent('#guide-exclude'), '旅游')
  await settings.getByRole('button', { name: '"日本历史"', exact: true }).click()
  assert.equal(await settings.textContent('#guide-must'), '日本历史')
  await settings.fill('#guide-text', '录音 “电流声” -"现场版"')
  assert.equal(await settings.textContent('#guide-positive'), '录音、电流声')
  assert.equal(await settings.textContent('#guide-exclude'), '现场版')
  // 捕获复制内容，避免覆盖系统剪贴板。
  await settings.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => (window.copied = text) },
    })
  })
  await settings.click('#guide-copy')
  await settings.locator('#guide-note').filter({ hasText: '已复制' }).waitFor()
  assert.equal(await settings.evaluate(() => window.copied), '录音 “电流声” -"现场版"')
  await settings.evaluate(() => delete navigator.clipboard)
  await settings.fill('#guide-text', '')
  assert.ok(await settings.isDisabled('#guide-copy'))
  await settings.click('#guide .guide-steps a[href="#library"]')
  await settings.waitForSelector('#library')
  assert.equal((await state()).calls.length, 0)
  console.log('检索指南入口、示例、语法解析、复制与返回设置通过，未调用向量模型')
  const page = await ctx.newPage()
  await page.route('**/*', (route) =>
    route.request().resourceType() === 'document'
      ? route.fulfill({ contentType: 'text/html', body: favHeader })
      : route.abort()
  )
  await page.goto('https://space.bilibili.com/' + uid + '/favlist?fid=11')
  await page.click('#biliseek-launch')
  await page.waitForSelector('#biliseek-sync')
  assert.equal(await page.inputValue('#biliseek-mode'), 'keyword')
  assert.ok(await page.isDisabled('#biliseek-range'))
  await settings.click('nav a[href="#models"]')
  await page.click('#biliseek-sync')
  await settings.waitForSelector('#library')
  await page.click('#biliseek-close')
  assert.ok(await settings.isDisabled('#build'))
  assert.deepEqual(await settings.locator('.library-primary button.primary').evaluateAll(nodes => nodes.map(n => n.id)), ['read'])
  await settings.click('#read')
  await settings.waitForFunction(() => document.querySelectorAll('#folders input:checked').length === 2)
  assert.deepEqual(await settings.locator('.library-primary button.primary').evaluateAll(nodes => nodes.map(n => n.id)), ['sync'])
  assert.equal(await settings.textContent('#selection'), '已选 2 / 2')
  await settings.click('#none')
  assert.equal(await settings.textContent('#selection'), '已选 0 / 2')
  for (const dismiss of ['Escape', 'button']) {
    await settings.click('#sync')
    await settings.waitForSelector('#alert.error')
    if (dismiss === 'Escape') await settings.keyboard.press('Escape')
    else await settings.click('#dismissAlert')
    assert.ok(await settings.isHidden('#alert'))
  }
  await settings.locator('#folders input').first().press('Space')
  assert.equal(await settings.textContent('#selection'), '已选 1 / 2')
  await settings.click('#all')
  assert.equal(await settings.textContent('#selection'), '已选 2 / 2')
  await settings.click('#full')
  await settings.locator('#count').filter({ hasText: '34' }).waitFor({ timeout: 20000 })
  const status = await send({ type: 'status' })
  assert.equal(status.count, 34)
  assert.equal(status.ready, 0)
  assert.equal(status.estimate.inputs, 37)
  assert.equal(await settings.textContent('#coverageText'), '0%')
  assert.equal(await settings.textContent('#inputCount'), '37 段')
  assert.equal((await state()).views, 1)
  assert.equal((await search('"阵列定位预处理"')).total, 1)
  assert.equal((await search('排除作者')).total, 0)
  assert.equal((await search('排除夹名')).total, 0)
  assert.equal((await search('教程', { folders: ['22'] })).total, 1)
  assert.equal((await state()).calls.length, 0)
  console.log('同步、跨夹去重、详情补全与纯关键词通过')
  // 使用未保存的表单测试连接，验证输入内容、请求次数和权限范围。
  await settings.evaluate(() => {
    window.probes = []
    chrome.permissions.request = async ({ origins }) => origins.every(origin => origin === 'https://model.invalid/*')
    window.fetch = async (url, options) => {
      window.probes.push([url, options.method, options.body ? JSON.parse(options.body).input : options.headers.get('Depth')])
      if (options.method === 'PROPFIND')
        return new Response('<d:multistatus xmlns:d="DAV:"><d:collection/></d:multistatus>', { status: 207 })
      return Response.json({ data: [{ index: 0, embedding: [1, 2, 3] }] })
    }
  })
  await settings.click('nav a[href="#models"]')
  await settings.click('#showKey')
  assert.equal(await settings.getAttribute('#key', 'type'), 'text')
  await settings.fill('#model', 'renamed')
  await settings.click('#new')
  await settings.waitForSelector('dialog[open]')
  const previousLabel = await settings.getAttribute('dialog[open]', 'aria-labelledby')
  await settings.keyboard.press('Escape')
  await settings.waitForSelector('dialog', { state: 'detached' })
  assert.equal(await settings.inputValue('#model'), 'renamed')
  await settings.click('#testProfile')
  await settings.locator('#profileStatus').filter({ hasText: '3 维' }).waitFor()
  assert.equal((await send({ type: 'info' })).model, 'demo')
  for (const name of ['renamed', 'demo']) {
    await settings.fill('#model', name)
    await settings.press('#model', 'Enter')
    await settings.locator('#profileStatus').filter({ hasText: '已保存' }).waitFor()
    assert.equal(await settings.locator('#profiles option').count(), 2)
    assert.equal((await send({ type: 'info' })).model, name)
  }
  await settings.click('nav a[href="#remote"]')
  await settings.fill('#davUrl', 'https://model.invalid/webdav')
  await settings.click('#testDav')
  await settings.locator('#davStatus').filter({ hasText: '连接成功' }).waitFor()
  assert.deepEqual(await settings.evaluate(() => window.probes), [
    ['https://model.invalid/v1/embeddings', 'POST', ['测试']],
    ['https://model.invalid/webdav/', 'PROPFIND', '0'],
  ])
  await settings.fill('#davUrl', '')
  await settings.click('nav a[href="#backup"]')
  await settings.check('#autoBackup')
  await settings.waitForSelector('#backupForm[data-dirty] .dirty-note')
  await settings.uncheck('#autoBackup')
  assert.equal(await settings.locator('form[data-dirty]').count(), 0)
  await settings.click('nav a[href="#library"]')
  console.log('模型配置覆盖、脏表单保护、按回车保存及两类连接测试通过')
  await change({ holdModel: true })
  // 挂起状态请求，确保两次点击均在确认框出现前发生。
  const checks = await settings.evaluate(async () => {
    const send = chrome.runtime.sendMessage
    const { promise, resolve } = Promise.withResolvers()
    let calls = 0
    chrome.runtime.sendMessage = async (request) => {
      if (request.type === 'status') {
        calls++
        await promise
      }
      return send.call(chrome.runtime, request)
    }
    const button = document.querySelector('#build')
    button.click()
    button.click()
    await Promise.resolve()
    chrome.runtime.sendMessage = send
    resolve()
    return { calls, disabled: button.disabled }
  })
  assert.deepEqual(checks, { calls: 1, disabled: true })
  await settings.waitForSelector('dialog[open]')
  await settings.evaluate(() => document.querySelector('#remove').click())
  assert.equal(await settings.locator('dialog[open]').count(), 1)
  assert.notEqual(await settings.getAttribute('dialog[open]', 'aria-labelledby'), previousLabel)
  for (const attr of ['aria-labelledby', 'aria-describedby']) {
    const id = await settings.getAttribute('dialog[open]', attr)
    assert.equal(await settings.locator('#' + id).count(), 1)
  }
  assert.equal(await settings.evaluate(() => document.activeElement.textContent), '取消')
  await settings.click('dialog[open] .biliseek-confirm')
  await settings.click('nav a[href="#backup"]')
  await settings.waitForSelector('#taskBar progress[value]')
  assert.ok(await settings.isHidden('#alert'))
  if (process.env.CAPTURE_DIR) {
    await settings.setViewportSize({ width: 390, height: 844 })
    await settings.emulateMedia({ colorScheme: 'dark' })
    await settings.screenshot({ path: join(process.env.CAPTURE_DIR, 'progress.png') })
    assert.ok(await settings.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await settings.setViewportSize({ width: 1280, height: 720 })
    await settings.emulateMedia({ colorScheme: 'light' })
  }
  for (const id of ['read', 'all', 'none', 'backupNow']) assert.ok(await settings.isDisabled('#' + id))
  await settings.waitForSelector('#pause')
  await change({ holdModel: false })
  await worker.evaluate(() => globalThis.resumeModel?.())
  await settings.click('nav a[href="#library"]')
  await settings.locator('#ready').filter({ hasText: '34' }).waitFor({ timeout: 20000 })
  assert.equal(await settings.textContent('#coverageText'), '100%')
  assert.equal(await settings.locator('#coverage').evaluate((bar) => bar.position), 1)
  if (process.env.CAPTURE_DIR) {
    await settings.evaluate(() => window.scrollTo(0, 0))
    await settings.screenshot({ path: join(process.env.CAPTURE_DIR, 'library.png'), fullPage: true })
    await settings.click('a[href="#models"]')
    await settings.screenshot({ path: join(process.env.CAPTURE_DIR, 'models.png'), fullPage: true })
    await settings.click('a[href="#library"]')
  }
  assert.equal((await send({ type: 'info' })).ready, 34)
  const beforeSync = await state()
  assert.deepEqual(await settings.locator('.sync-modes button').allTextContents(), ['增量同步', '全量核对'])
  await settings.click('#sync')
  await settings.locator('#task').filter({ hasText: '核对编号 2 夹' }).waitFor()
  assert.equal((await state()).contentPages, beforeSync.contentPages)
  assert.equal((await state()).idLists, 2)
  assert.equal((await state()).calls.length, beforeSync.calls.length)
  const verified = await send({ type: 'status' })
  assert.equal(verified.ready, 34)
  assert.ok(verified.verify > verified.full)
  console.log('两个同步按钮通过，增量逐夹核对编号，无变化时零分页，已有向量保留')
  const inputs = (await state()).calls.flatMap((c) => c.input)
  assert.equal(inputs.length, 37)
  assert.ok(!inputs.some((s) => /排除作者|排除夹名|BV0000/.test(s)))
  const query = '水下声音定位'
  assert.equal((await search(query, { mode: 'semantic' })).hits[0].video.title, '声呐教程')
  const calls = (await state()).calls.length
  const cached = await search(query, { mode: 'mixed', looseness: 80 })
  assert.equal((await state()).calls.length, calls)
  assert.equal(cached.hits[0].scores['最终排名'], 1)
  await change({ failApi: true })
  const fallback = await search('规划', { mode: 'semantic' })
  assert.equal(fallback.semanticUsed, false)
  assert.match(fallback.notice, /关键词/)
  assert.equal(fallback.hits[0].video.title, '规划教程')
  await change({ failApi: false })
  console.log('建库、语义召回、缓存、评分和接口失败降级通过')

  const other = { ...profile, model: 'other', name: '模型二' }
  const otherId = createHash('sha256')
    .update(other.url + '\n' + other.model)
    .digest('hex')
  await send({
    type: 'save',
    config: { ...config, profiles: [profile, other], selected: otherId, active: model },
  })
  assert.equal((await send({ type: 'info' })).model, 'demo')
  await settings.reload()
  await settings.locator('#activeModel').filter({ hasText: 'demo' }).waitFor()
  assert.match(await settings.textContent('#modelName'), /other/)
  assert.equal(await settings.textContent('#coverageText'), '100%')
  assert.equal((await send({ type: 'run', action: 'build', model: otherId })).state, 'done')
  assert.equal((await send({ type: 'info' })).model, 'other')
  const afterSwitch = (await state()).calls.length
  await search(query, { mode: 'semantic' })
  assert.equal((await state()).calls.length, afterSwitch + 1)
  assert.equal((await send({ type: 'status' })).indexes.length, 2)
  await send({ type: 'save', config: { ...config, active: model, confirmed: [model] } })
  await search(query, { mode: 'semantic' })
  assert.equal((await state()).calls.length, afterSwitch + 1)
  console.log('同维度双模型切换、缓存隔离和原有索引复用通过')
  await page.mouse.move(0, 0)
  await page.reload()
  await page.waitForSelector('#biliseek-launch')
  await page.evaluate(() => {
    window.siteInputCount = 0
    document.querySelector('input').addEventListener('input', () => window.siteInputCount++)
  })
  await worker.evaluate(() => {
    globalThis.fixture.holdNav = true
    globalThis.navGate = new Promise(resolve => { globalThis.resumeNav = resolve })
    globalThis.warming = new Promise(resolve => { globalThis.navStarted = resolve })
  })
  await page.hover('#biliseek-launch')
  await worker.evaluate(() => Promise.race([
    globalThis.warming,
    new Promise((_, reject) => setTimeout(() => reject(new Error('悬停未预热')), 5000)),
  ]))
  await page.click('#biliseek-launch')
  const input = page.locator('input.fav-list-header-filter__search')
  await page.keyboard.insertText('教程')
  assert.equal(await input.inputValue(), '教程')
  assert.equal(await page.evaluate(() => window.siteInputCount), 0)
  assert.equal(await page.getAttribute('#biliseek-panel', 'aria-busy'), 'true')
  await worker.evaluate(() => {
    globalThis.fixture.holdNav = false
    globalThis.resumeNav()
  })
  await page.waitForSelector('#biliseek-panel[aria-busy="false"]')
  assert.equal(await page.inputValue('#biliseek-mode'), 'mixed')
  await page.waitForSelector('.biliseek-card mark')
  assert.equal(await input.inputValue(), '教程')
  await input.fill('')
  await page.addStyleTag({ content: '#biliseek-panel button, .biliseek-card, dialog.biliseek-dialog { display:none !important }' })
  assert.equal(await page.evaluate(() => document.querySelector('#biliseek-panel').shadowRoot.mode), 'open')
  assert.equal(await page.evaluate(() => document.querySelector('#biliseek-mode')), null)
  for (const [color, theme] of [['#18191c', 'dark'], ['#fff', 'light']]) {
    await page.evaluate(color => document.documentElement.style.setProperty('--bg1', color), color)
    await page.waitForSelector('#biliseek-panel[data-biliseek-theme="' + theme + '"]')
  }
  await page.emulateMedia({ colorScheme: 'light' })
  const style = await page.addStyleTag({ content: ':root { --bg1: rgba(10, 20, 30, .8) !important }' })
  await page.waitForSelector('#biliseek-panel[data-biliseek-theme="dark"]')
  await style.evaluate(node => { node.firstChild.data = ':root { --bg1: rgba(0, 0, 0, 0) !important }' })
  await page.waitForSelector('#biliseek-panel[data-biliseek-theme="light"]')
  await page.route('**/theme.css', route => route.fulfill({
    contentType: 'text/css', body: ':root { --bg1: #222 !important }',
  }))
  const link = await page.addStyleTag({ url: 'https://space.bilibili.com/theme.css' })
  await page.waitForSelector('#biliseek-panel[data-biliseek-theme="dark"]')
  await link.evaluate(node => node.remove())
  await page.waitForSelector('#biliseek-panel[data-biliseek-theme="light"]')
  await style.evaluate(node => node.remove())
  await page.click('#biliseek-scope')
  await page.waitForSelector('#biliseek-folders:popover-open')
  const focused = () => page.locator('#biliseek-folders input:focus').inputValue()
  assert.equal(await focused(), '')
  await page.keyboard.press('ArrowDown')
  assert.equal(await focused(), '11')
  await page.keyboard.press('ArrowUp')
  assert.equal(await focused(), '')
  assert.ok(await page.locator('#biliseek-folders').evaluate(node =>
    node.getBoundingClientRect().right <= document.documentElement.clientWidth - 7))
  await page.keyboard.press('Escape')
  await page.waitForSelector('#biliseek-folders', { state: 'hidden' })
  await page.waitForSelector('#biliseek-scope:focus')
  const beforeTyping = (await state()).calls.length
  await input.fill('教程')
  await page.waitForSelector('.biliseek-card mark')
  if (process.env.CAPTURE_DIR) await page.screenshot({ path: join(process.env.CAPTURE_DIR, 'results.png') })
  assert.equal(await page.locator('.biliseek-card').count(), 30)
  assert.match(await page.textContent('#biliseek-more'), /30\s*\/\s*32/)
  assert.ok(await page.isDisabled('#biliseek-range'))
  assert.equal(await page.locator('.items').isVisible(), false)
  assert.equal((await state()).calls.length, beforeTyping)
  await page.click('#biliseek-more')
  await page.locator('.biliseek-card').nth(31).waitFor()
  await change({ holdModel: true })
  await input.press('Enter')
  await page.waitForSelector('#biliseek-results[aria-busy="true"] .biliseek-card')
  assert.equal(await page.locator('.biliseek-card').count(), 32)
  await page.waitForSelector('#biliseek-batch:disabled')
  await change({ holdModel: false })
  await worker.evaluate(() => globalThis.resumeModel?.())
  await page.waitForSelector('#biliseek-results[aria-busy="false"] .biliseek-scores')
  assert.ok(await page.isEnabled('#biliseek-range'))
  assert.equal((await state()).calls.length, beforeTyping + 1)
  await page.selectOption('#biliseek-mode', 'semantic')
  await input.fill(query)
  await input.press('Enter')
  await page.waitForSelector('#biliseek-results[aria-busy="false"] .biliseek-title')
  assert.equal(await page.locator('.biliseek-title').first().textContent(), '声呐教程')
  for (const mode of ['semantic', 'mixed']) {
    await page.selectOption('#biliseek-mode', mode)
    const query = mode === 'mixed' ? '规划教程' : '绘画 教程'
    const before = (await state()).calls.length
    await change({ failApi: true })
    await input.fill(query)
    await input.press('Enter')
    await page.locator('#biliseek-notice').filter({ hasText: '401' }).waitFor()
    assert.match(await page.textContent('#biliseek-notice'), /秒后按回车重试/)
    assert.ok(await page.isDisabled('#biliseek-range'))
    await page.dispatchEvent('#biliseek-range', 'input')
    assert.equal(await page.getAttribute('#biliseek-results', 'aria-busy'), 'false')
    if (mode === 'semantic') {
      await page.click('#biliseek-more')
      await page.locator('.biliseek-card').nth(31).waitFor()
    }
    assert.equal((await state()).calls.length, before + 1)
    await change({ failApi: false })
    await input.press('Enter')
    await page.waitForSelector('#biliseek-results[aria-busy="false"] .biliseek-card')
    assert.equal((await state()).calls.length, before + 1)
    assert.ok(await page.isDisabled('#biliseek-range'))
    await send({ type: 'save', config: { ...config, active: model, confirmed: [model] } })
    await input.press('Enter')
    await page.waitForSelector('#biliseek-range:enabled')
    assert.equal((await state()).calls.length, before + 2)
  }
  console.log('连续点击仅一次状态查询、单层弹窗、动态样式表、降级停用滑块与回车重试通过')
  await page.click('#biliseek-close')
  assert.equal(await input.inputValue(), '')
  assert.equal(await page.locator('.items').isVisible(), true)
  assert.equal(await page.evaluate(() => window.siteInputCount), 0)
  await input.fill('原生')
  assert.equal(await page.evaluate(() => window.siteInputCount), 1)
  console.log('原生控件接管、高亮、分页、混合与纯语义模式、退出恢复通过')

  await change({ changed: true, missingPage: true })
  assert.equal((await send({ type: 'run', action: 'full' })).state, 'failed')
  assert.equal((await send({ type: 'status' })).trash, 0)
  await change({ missingPage: false })
  await run('full', true)
  const after = await send({ type: 'status' })
  assert.equal(after.invalid, 1)
  assert.equal(after.trash, 1)
  assert.equal((await search('下架前', { status: 'invalid' })).total, 1)
  assert.equal((await search('即将取消', { status: 'trash' })).total, 1)
  assert.equal((await search('即将取消')).total, 0)
  await input.fill('')
  await page.click('#biliseek-launch')
  await page.selectOption('#biliseek-status', 'invalid')
  await page.click('.biliseek-history summary')
  assert.match(await page.innerText('.biliseek-history'), /归档的历史介绍/)
  await page.selectOption('#biliseek-status', 'trash')
  await page.locator('.biliseek-title').filter({ hasText: '即将取消' }).waitFor()
  await page.click('.biliseek-history summary')
  assert.match(await page.innerText('.biliseek-history'), /排除夹名11/)
  await page.click('#biliseek-close')
  const deleted = []
  await settings.click('#cleanPreview')
  await settings.waitForSelector('#cleanExecute')
  const report = await settings.textContent('#cleanReport')
  const deletion = Promise.withResolvers()
  await ctx.addCookies(['DedeUserID', 'bili_jct'].map(name => ({
    name, value: name === 'DedeUserID' ? uid : 'test', domain: '.bilibili.com', path: '/', secure: true,
  })))
  await page.route('https://api.bilibili.com/x/v3/fav/resource/batch-del', async route => {
    const form = new URLSearchParams(route.request().postData())
    deleted.push([form.get('media_id'), form.get('resources')])
    await deletion.promise
    await route.fulfill({
      headers: { 'access-control-allow-origin': 'https://space.bilibili.com', 'access-control-allow-credentials': 'true' },
      json: { code: deleted.length === 1 ? 0 : -412 },
    })
  })
  await page.click('#biliseek-launch')
  await input.fill('声呐')
  await page.click('#biliseek-batch')
  await page.check('#biliseek-all')
  assert.match(await page.innerText('.biliseek-membership'), /排除夹名11、排除夹名22/)
  await page.evaluate(() => document.documentElement.style.setProperty('--bg1', '#18191c'))
  await page.waitForSelector('#biliseek-panel[data-biliseek-theme="dark"]')
  await page.click('#biliseek-delete')
  assert.match(await page.innerText('dialog[open]'), /声呐教程/)
  assert.equal(await page.evaluate(() => document.querySelector('#biliseek-panel').shadowRoot.activeElement.textContent), '取消')
  assert.equal(await page.evaluate(() => document.querySelector('dialog.biliseek-dialog')), null)
  const danger = page.locator('dialog[open] .biliseek-danger')
  const background = () => danger.evaluate(node => getComputedStyle(node).backgroundColor)
  const normal = await background()
  await danger.hover()
  assert.notEqual(await background(), normal)
  if (process.env.CAPTURE_DIR) await page.screenshot({ path: join(process.env.CAPTURE_DIR, 'delete.png') })
  await page.keyboard.press('Escape')
  await page.waitForSelector('dialog', { state: 'detached' })
  assert.deepEqual(deleted, [])
  await page.click('#biliseek-delete')
  await page.click('dialog[open] .biliseek-confirm')
  try {
    await settings.locator('#taskMessage').filter({ hasText: '取消收藏' }).waitFor()
    assert.equal((await send({ type: 'cleanProgress' })).kind, 'delete')
    assert.ok(await settings.isDisabled('#cleanExecute'))
    assert.equal(await settings.textContent('#cleanReport'), report)
  } finally {
    deletion.resolve()
  }
  await page.locator('#biliseek-feedback').filter({ hasText: '已停止' }).waitFor()
  await settings.waitForSelector('#cleanExecute:enabled')
  assert.equal(await settings.textContent('#cleanReport'), report)
  await settings.click('#cleanCancel')
  assert.deepEqual(deleted, [['11', '1:2'], ['22', '1:2']])
  assert.equal(await page.locator('.biliseek-card').count(), 1)
  assert.equal(await page.textContent('.biliseek-membership'), '排除夹名22')
  await page.click('#biliseek-close')
  console.log('历史简介、回收站原夹名、批量删除取消和部分失败保留正确归属通过')
  await input.evaluate(node => { node.disabled = true })
  await page.waitForSelector('#biliseek-launch.biliseek-fixed')
  await input.evaluate(node => {
    const replacement = node.cloneNode()
    replacement.disabled = false
    replacement.addEventListener('input', () => window.siteInputCount++)
    node.replaceWith(replacement)
  })
  await page.waitForSelector('.fav-list-header #biliseek-launch')
  assert.equal(await page.locator('#biliseek-launch').count(), 1)
  const cdp = await ctx.newCDPSession(settings)
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' })
  await settings.click('nav a[href="#backup"]')
  await settings.click('#export')
  await settings.waitForFunction(() => !document.querySelector('#export').disabled)
  const exportStatus = await settings.textContent('#exportStatus')
  const manual = exportStatus.slice('已导出至 '.length)
  assert.ok(manual.startsWith(join(downloads, 'BiliSeek-' + uid + '-')), exportStatus)
  assert.equal(dirname(manual), downloads)
  assert.ok(existsSync(manual) && manual.endsWith('.zip'))
  assert.ok(!(await send({ type: 'status' })).backup?.time)
  assert.equal(await settings.locator('#authorizeRoot, #choose, #location').count(), 0)
  for (let i = 0; i < 4; i++) await run('backup')
  const backups = readdirSync(downloads).filter((name) => name.startsWith('biliseek-auto-' + uid + '-'))
  assert.equal(backups.length, 3)
  assert.ok(existsSync(manual))
  assert.ok(!existsSync(join(downloads, 'BiliSeek')))
  console.log('手动导出和后台备份直接写入默认下载目录，四次后台备份保留三份，手动导出仍在')
  if (process.env.BILISEEK_SCALE) {
    await change({ dimension: 1024 })
    const { verifyScale } = await import('./browser-scale.mjs')
    await verifyScale(settings, profileDir, uid, model, send, search, worker)
  }
  await page.click('#biliseek-launch')
  await run('backup')
  const savedBackup = (await send({ type: 'status' })).backup
  assert.ok(savedBackup.time)
  assert.equal(dirname(savedBackup.location), downloads)
  assert.ok(existsSync(savedBackup.location))
  assert.ok(existsSync(manual))
  await cdp.send('Browser.setDownloadBehavior', {
    behavior: 'allowAndName',
    downloadPath: join(profileDir, 'playwright'),
    eventsEnabled: true,
  })
  console.log('后台离屏文档与下载目录备份通过')

  await change({ uid: 77665544 })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForSelector('#biliseek-panel', { state: 'detached' })
  assert.equal((await send({ type: 'info' })).count, 0)
  assert.match((await message({ type: 'status' })).error, /账号/)
  assert.deepEqual(errors, [])
  console.log('断页恢复、失效、取消收藏和账号隔离通过。浏览器版本', ctx.browser()?.version())

  // 保持收藏页打开，真实重载临时扩展，观察旧内容脚本所在隔离环境的异常。
  const runtime = await ctx.newCDPSession(page)
  runtime.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    errors.push(exceptionDetails.exception?.description ?? exceptionDetails.text)
  })
  await runtime.send('Runtime.enable')
  await change({ uid: Number(uid) })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForSelector('#biliseek-launch')
  await input.fill('原生查询')
  const nativeEvents = await page.evaluate(() => window.siteInputCount)
  await page.click('#biliseek-launch')
  await page.waitForSelector('#biliseek-panel[aria-busy="false"]')
  await input.fill('重载前的增强查询')
  await page.waitForSelector('.fav-list-main.biliseek-showing')
  assert.equal(await page.locator('.items').isVisible(), false)
  await settings.evaluate(() => setTimeout(() => chrome.runtime.reload(), 0))
  await page.waitForFunction(
    () => {
      window.dispatchEvent(new Event('focus'))
      return !document.querySelector('#biliseek-panel, #biliseek-launch')
    },
    undefined,
    { polling: 100 }
  )
  assert.equal(await input.inputValue(), '原生查询')
  assert.equal(await input.getAttribute('placeholder'), '请输入关键词')
  assert.equal(await page.locator('.items').isVisible(), true)
  await page.evaluate(() => {
    document.body.append(document.createElement('div'))
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })
  await input.fill('重载后的原生查询')
  assert.equal(await page.evaluate(() => window.siteInputCount), nativeEvents + 1)
  assert.equal(await page.locator('#biliseek-launch, #biliseek-panel').count(), 0)
  assert.deepEqual(errors, [])
  console.log('扩展重载后旧收藏页已恢复原生输入、列表和事件，重复聚焦及 DOM 变化无未捕获异常')
} finally {
  await ctx.close()
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}
