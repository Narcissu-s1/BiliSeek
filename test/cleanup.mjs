// 使用隔离的临时用户目录原地升级。外联被阻断，所有 B 站和向量接口均由测试替代。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { unzipSync } from 'fflate'
import { chromium } from 'playwright-core'

const uid = '99887766'
const previousVersion = '0.2.1'
const previous = resolve(import.meta.dirname, `../../BiliSeek-${previousVersion}-Chrome.zip`)
const current = resolve(import.meta.dirname, '../extension')
const root = mkdtempSync(join(tmpdir(), 'biliseek-upgrade-'))
const extension = join(root, 'extension')
const profile = join(root, 'profile')
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const useCdp = !!process.env.CHROME_PATH
const errors = []
let context

function fixtures({ uid, changed }) {
  const state = (globalThis.fixture = { uid, changed, cleaned: [], embeddings: 0, unexpected: [] })
  const row = (id, title, invalid = false) => ({
    id,
    bvid: 'BV' + String(id).padStart(10, '0'),
    type: 2,
    attr: invalid ? 9 : 0,
    title: invalid ? '已失效视频' : title,
    intro: invalid ? '' : title + '的简介',
    fav_time: 1700000000 + id,
  })
  const ok = (data) => Response.json({ code: 0, data })
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input)
    if (url.href === 'https://model.invalid/v1/embeddings') {
      state.embeddings++
      const { input, model } = JSON.parse(options.body)
      return Response.json({
        data: input.map((text, index) => ({
          index,
          embedding: [text.length, model === 'A' ? 1 : 2, index + 1],
        })),
      })
    }
    const folders = {
      11: [row(1, '正常视频'), row(2, '下架前的标题', state.changed)],
      22: [row(3, '未选夹的正常视频'), row(4, '未选夹失效视频', true)],
      33: [],
    }
    for (const id of state.cleaned) folders[id] = folders[id].filter((item) => !item.attr)
    const id = url.searchParams.get('media_id')
    if (url.origin === 'https://api.bilibili.com') {
      if (!options.method || options.method === 'GET') {
        switch (url.pathname) {
          case '/x/web-interface/nav':
            return ok({ isLogin: true, mid: +state.uid })
          case '/x/v3/fav/folder/created/list-all':
            return ok({
              count: 3,
              list: Object.entries(folders).map(([key, items]) => ({
                id: +key,
                title: '测试夹' + key,
                media_count: items.length,
              })),
            })
          case '/x/v3/fav/resource/list':
            return ok({
              info: { id: +id, mid: +state.uid, media_count: folders[id].length },
              medias: folders[id],
              has_more: false,
            })
          case '/x/v3/fav/resource/ids':
            return ok(folders[id].map(({ id, type, bvid }) => ({ id, type, bvid })))
        }
      }
    }
    state.unexpected.push(url.href)
    throw new Error('未模拟的请求 ' + url.href)
  }
}

async function launch(version) {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_PATH || (existsSync(edge) ? edge : undefined),
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions', '--headless'],
    args: [
      '--headless=new',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-first-run',
      ...(useCdp
        ? ['--enable-unsafe-extension-debugging']
        : ['--disable-extensions-except=' + extension, '--load-extension=' + extension]),
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=http://127.0.0.1:1',
    ],
  })
  context.setDefaultTimeout(10000)
  context.on('weberror', (error) => errors.push(error.error().message))
  const background = (worker) => worker.url().endsWith('/background.js')
  let worker
  // Chrome 测试版在全新临时配置中由 Playwright 的调试管道加载本目录。
  if (useCdp) {
    const session = await context.browser().newBrowserCDPSession()
    const loaded = context.waitForEvent('serviceworker', background)
    await session.send('Extensions.loadUnpacked', { path: extension })
    worker = await loaded
    await session.detach()
  } else {
    worker =
      context.serviceWorkers().find(background) ?? (await context.waitForEvent('serviceworker', background))
  }
  const page = await context.newPage()
  const optionsUrl = new URL('options.html', worker.url()).href
  await worker.evaluate(fixtures, { uid, changed: version !== previousVersion })
  assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().version), version)
  await page.goto(optionsUrl)
  await page.locator('#account').filter({ hasText: uid }).waitFor()
  const message = (type, params = {}) =>
    page.evaluate((msg) => chrome.runtime.sendMessage(msg), {
      uid,
      type,
      ...params,
    })
  const send = async (type, params) => {
    const response = await message(type, params)
    assert.ok(response && !response.error, response?.error || type)
    return response
  }
  const run = async (action, model = '') => {
    const job = await send('run', { action, model })
    assert.equal(job.state, 'done', job.message)
  }
  const state = () => worker.evaluate(() => globalThis.fixture)
  return { id: new URL(worker.url()).hostname, worker, page, message, send, run, state }
}

// 按数据库键顺序比较每个 Float32Array 的原始字节及文本指纹，避免只检查数量。
function readIndex(page) {
  return page.evaluate(async (uid) => {
    const read = (request) =>
      new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    const db = await read(indexedDB.open('biliseek'))
    const tx = db.transaction(['meta', 'vectors'])
    const table = tx.objectStore('vectors')
    const [meta, keys, pairs] = await Promise.all([
      read(tx.objectStore('meta').get(uid)),
      read(table.getAllKeys()),
      read(table.getAll()),
    ])
    db.close()
    const bytes = (array) => Array.from(new Uint8Array(array.buffer, array.byteOffset, array.byteLength))
    const vectors = pairs.map(({ title, combined, titleHash, combinedHash }, i) => ({
      key: keys[i],
      title: bytes(title),
      combined: bytes(combined),
      titleHash,
      combinedHash,
    }))
    return { meta, vectors, settings: await chrome.storage.local.get(['settings:' + uid, 'profiles']) }
  }, uid)
}

try {
  mkdirSync(extension)
  for (const [name, bytes] of Object.entries(unzipSync(readFileSync(previous)))) {
    assert.match(name, /^[\w.-]+$/)
    writeFileSync(join(extension, name), bytes)
  }
  const old = await launch(previousVersion)
  const profiles = ['A', 'B'].map((model) => ({
    model,
    name: model,
    url: 'https://model.invalid/v1',
    key: 'dummy',
    batch: 16,
    concurrency: 1,
    rpm: 120,
  }))
  for (const p of profiles) {
    const selected = createHash('sha256')
      .update(p.url + '\n' + p.model)
      .digest('hex')
    const saved = await old.page.evaluate((uid) => chrome.storage.local.get('settings:' + uid), uid)
    const config = {
      active: '',
      confirmed: [],
      allowed: ['11'],
      autoBackup: false,
      davOn: false,
      autoEmbed: false,
      ...saved['settings:' + uid],
      profiles,
      selected,
    }
    await old.send('save', { config })
    if (p.model === 'A') await old.run('full')
    await old.run('build', selected)
  }
  await old.worker.evaluate(() => {
    globalThis.fixture.changed = true
  })
  await old.run('full')
  const before = await readIndex(old.page)
  assert.equal(before.vectors.length, 4)
  assert.equal((await old.send('status')).invalid, 1)
  assert.deepEqual((await old.state()).unexpected, [])
  cpSync(current, extension, { recursive: true })
  // 旧版仍在运行时原地覆盖并重新加载，随后重启，模拟用户更新和再次打开浏览器。
  if (!useCdp) {
    await old.page.evaluate(() => setTimeout(() => chrome.runtime.reload(), 0))
    await new Promise((resolve) => setTimeout(resolve, 1200))
  }
  await context.close()

  const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'))
  assert.ok(!manifest.permissions.includes('cookies') && !manifest.optional_permissions?.includes('cookies'))
  const app = await launch(manifest.version)
  await app.page.locator('#version').filter({ hasText: 'v' + manifest.version }).waitFor()
  assert.equal(app.id, old.id)
  assert.deepEqual(await readIndex(app.page), before)
  console.log('同目录升级通过，扩展 ID、索引元数据、配置和双模型向量字节均未改变。')

  const csrf = '0123456789abcdef0123456789abcdef'
  const space = 'https://space.bilibili.com'
  const favUrl = space + '/' + uid + '/favlist'
  const posts = []
  let visits = 0
  let reject = true
  await context.route(space + '/**', async (route) => {
    if (route.request().isNavigationRequest()) visits++
    await route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><meta charset="utf-8"><title>模拟收藏页</title><main>收藏测试</main>',
    })
  })
  // 仅在浏览器网络边界模拟响应，前台必须真实发起带会话的跨域表单请求。
  await context.route('https://api.bilibili.com/x/v3/fav/resource/clean', async (route) => {
    const request = route.request()
    const headers = await request.allHeaders()
    const form = new URLSearchParams(request.postData())
    const id = form.get('media_id')
    posts.push({
      page: request.frame().page(),
      url: request.frame().url(),
      method: request.method(),
      headers,
      form: Object.fromEntries(form),
    })
    if (!reject && ['11', '22'].includes(id))
      await app.worker.evaluate((id) => globalThis.fixture.cleaned.push(id), id)
    await route.fulfill({
      status: reject ? 412 : 200,
      headers: { 'access-control-allow-origin': space, 'access-control-allow-credentials': 'true' },
      contentType: reject ? 'text/html' : 'application/json',
      body: reject ? '<html>412</html>' : JSON.stringify({ code: 0, data: 0 }),
    })
  })
  function checkPost(post, id) {
    assert.equal(post.method, 'POST')
    assert.equal(new URL(post.url).pathname, '/' + uid + '/favlist')
    assert.equal(post.headers.origin, space)
    assert.equal(new URL(post.headers.referer).origin, space)
    assert.match(post.headers['content-type'], /^application\/x-www-form-urlencoded/i)
    assert.ok(post.headers.cookie?.includes('DedeUserID=' + uid))
    assert.ok(post.headers.cookie?.includes('bili_jct=' + csrf))
    assert.ok(post.headers.cookie?.includes('SESSDATA=testsession'))
    assert.deepEqual(post.form, { media_id: id, csrf })
  }
  await context.addCookies(
    [
      ['bili_jct', csrf],
      ['DedeUserID', uid],
      ['SESSDATA', 'testsession'],
    ].map(([name, value]) => ({
      name,
      value,
      domain: '.bilibili.com',
      path: '/',
      secure: true,
      httpOnly: name === 'SESSDATA',
    }))
  )
  assert.ok((await app.message('cleanExecute', { token: 'fake' })).error)
  const plan = await app.send('cleanPreview')
  assert.deepEqual(
    plan.folders.map(({ id, count }) => [id, count]),
    [
      ['11', 1],
      ['22', 0],
    ]
  )
  await app.send('cleanCancel')
  assert.ok((await app.message('cleanExecute', { token: plan.token })).error)
  const pending = await app.send('cleanPreview')
  await app.worker.evaluate(() => {
    globalThis.fixture.uid = '11002200'
  })
  assert.match((await app.message('cleanExecute', { token: pending.token })).error, /账号/)
  await app.worker.evaluate((id) => {
    globalThis.fixture.uid = id
  }, uid)
  await app.page.click('#cleanPreview')
  await app.page.waitForSelector('#cleanExecute')
  await app.page.click('#cleanCancel')
  await app.page.waitForSelector('#cleanExecute', { state: 'hidden' })
  await app.page.click('#cleanPreview')
  await app.page.waitForSelector('#cleanExecute')
  assert.match(await app.page.innerText('#cleanReport'), /测试夹22/)
  assert.equal(visits, 0)
  assert.deepEqual(posts, [])
  assert.deepEqual(await readIndex(app.page), before)
  const token = await app.page.evaluate(
    async () => (await chrome.storage.session.get('cleanPreview')).cleanPreview.token
  )
  // 直接新建标签时首次导航可能早于 Playwright 挂接路由。仅测试中让第一次自动开页
  // 先进入空白页，待浏览器挂好路由后再导航到扩展指定的收藏地址。
  await app.worker.evaluate(() => {
    const create = chrome.tabs.create.bind(chrome.tabs)
    chrome.tabs.create = async (options) => {
      chrome.tabs.create = create
      globalThis.fixture.opened = options
      return create({ ...options, url: 'about:blank' })
    }
  })
  const created = context.waitForEvent('page')
  await app.page.click('#cleanExecute')
  const temporary = await created
  const { url, active } = (await app.state()).opened
  assert.equal(url, favUrl)
  assert.equal(active, false)
  await temporary.goto(url)
  const report = app.page.locator('#cleanReport')
  await report
    .filter({ hasText: 'HTTP 412' })
    .waitFor({ timeout: 30000 })
    .catch(async (error) => {
      throw new Error((await report.innerText()) + ' ' + (await app.page.innerText('#alert')), {
        cause: error,
      })
    })
  assert.match((await app.message('cleanExecute', { token })).error, /预览/)
  assert.equal(visits, 1)
  assert.equal(posts.length, 1)
  assert.ok(posts[0].page === temporary)
  if (!temporary.isClosed()) await temporary.waitForEvent('close', { timeout: 3000 })
  checkPost(posts[0], '11')
  assert.deepEqual((await app.state()).cleaned, [])
  assert.deepEqual(await readIndex(app.page), before)
  console.log('自动打开收藏页，首夹 HTTP 412 后无重试，后续收藏夹未提交，原索引和向量不变。')

  // 再次手动确认时应复用用户已打开的页面，且任务结束后用户的标签页保持打开。
  const existing = await context.newPage()
  await existing.goto(favUrl)
  await existing.waitForSelector('#biliseek-launch')
  assert.equal(visits, 2)
  reject = false
  await app.page.click('#cleanPreview')
  await app.page.waitForSelector('#cleanExecute')
  assert.equal(posts.length, 1)
  await app.page.click('#cleanExecute')
  await report
    .filter({ hasText: '已清理 2 个收藏夹' })
    .waitFor({ timeout: 30000 })
    .catch(async (error) => {
      throw new Error((await report.innerText()) + ' ' + (await app.page.innerText('#alert')), {
        cause: error,
      })
    })
  assert.equal(visits, 2)
  assert.ok(!existing.isClosed())
  assert.equal(posts.length, 3)
  assert.ok(posts[1].page === existing && posts[2].page === existing)
  checkPost(posts[1], '11')
  checkPost(posts[2], '22')
  assert.deepEqual((await app.state()).cleaned, ['11', '22'])
  const cleaned = await readIndex(app.page)
  assert.equal(cleaned.meta.uid, uid)
  assert.deepEqual(cleaned.vectors, before.vectors)
  await app.run('full')
  const after = await readIndex(app.page)
  assert.deepEqual(after.vectors, before.vectors)
  assert.deepEqual(after.settings, before.settings)
  assert.deepEqual(
    after.meta.videos.find((v) => v.status === 'active'),
    before.meta.videos.find((v) => v.status === 'active')
  )
  const status = await app.send('status')
  assert.deepEqual([status.count, status.ready, status.invalid, status.trash], [1, 1, 1, 0])
  const result = await app.send('search', {
    request: {
      text: '下架前',
      mode: 'keyword',
      status: 'invalid',
      folders: [],
      limit: 30,
      offset: 0,
      looseness: 50,
      debug: false,
    },
  })
  assert.equal(result.hits[0].video.title, '下架前的标题')
  assert.equal((await app.state()).embeddings, 0)
  assert.deepEqual((await app.state()).unexpected, [])
  assert.deepEqual(errors, [])
  console.log(
    '取消和无效令牌零写入，确认后仅清理非空夹，含未选夹。全量核对后正常收藏、失效历史和向量保留，零模型调用。浏览器',
    context.browser()?.version()
  )
} finally {
  await context?.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}
