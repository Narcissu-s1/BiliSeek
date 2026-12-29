// 将合成索引通过真实设置页导入，覆盖 5 千/1 万条的 IndexedDB、恢复与页面搜索。
import { writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { strict as assert } from 'node:assert'
import { makeBackup, readBackup } from '../src/backup-format.ts'

export async function verifyScale(settings, profileDir, uid, model, send, search, worker) {
  const folder = { id: '11', title: '技术视频', count: 0 }
  for (const n of [5000, 10000]) {
    const videos = []
    const rows = new Map()
    for (let i = 0; i < n; i++) {
      const bvid = 'BV' + String(i).padStart(10, '0')
      const name = i % 8 === 0 ? '声呐实验' : '绘画技法'
      const v = {
        bvid,
        title: name + ' 教程 ' + i,
        intro: '从基础知识到应用的分步说明。'.repeat(8) + i,
        status: 'active',
        folders: ['11'],
        updatedAt: i + 1,
        favTime: i + 1,
        author: '测试',
        cover: '',
        duration: 30,
      }
      videos.push(v)
      const vector = (offset) => {
        const a = new Float32Array(1024)
        a[i % 8 === 0 ? 0 : 2] = 0.8
        a[3 + ((i + offset) % 1021)] = 0.6
        return a
      }
      rows.set(bvid, { title: vector(0), combined: vector(1), titleHash: 't' + i, combinedHash: 'c' + i })
    }
    const blob = await makeBackup({
      videos,
      uid,
      vectors: { [model]: rows },
      tombstones: {},
      folders: [{ ...folder, count: n }],
      updatedAt: Date.now(),
    })
    const path = join(profileDir, 'synthetic-' + n + '.zip')
    await writeFile(path, new Uint8Array(await blob.arrayBuffer()))
    await settings.reload()
    await settings.locator('#account').filter({ hasText: uid }).waitFor()
    await settings.click('nav a[href="#backup"]')
    const start = performance.now()
    await settings.locator('#file').setInputFiles(path)
    await settings.click('dialog[open] .biliseek-confirm')
    await settings.waitForFunction(
      (n) => Number(document.querySelector('#count').textContent.replace(/\D/g, '')) === n,
      n,
      { timeout: 60000 }
    )
    const importMs = Math.round(performance.now() - start)
    assert.equal((await send({ type: 'info' })).ready, n)
    const totals = {}
    for (const mode of ['keyword', 'semantic', 'mixed']) {
      const q = mode === 'keyword' ? '声呐' : '水下声音定位'
      const times = []
      for (let i = 0; i < 8; i++) {
        const t = performance.now()
        const res = await search(q, { mode })
        if (i) times.push(performance.now() - t)
        assert.equal(res.total, n / 8, mode + ' · ' + (res.notice ?? ''))
      }
      totals[mode] = Number(times.sort((a, b) => a - b)[3].toFixed(1))
    }
    await settings.click('#export')
    await settings.waitForFunction(() => !document.querySelector('#export').disabled)
    const status = await settings.textContent('#exportStatus')
    assert.ok(status.startsWith('已导出至 ' + join(profileDir, 'downloads', 'BiliSeek-' + uid + '-')), status)
    const out = status.slice('已导出至 '.length)
    assert.equal((await stat(out)).size, blob.size)
    const saved = await readBackup(await (await import('node:fs')).openAsBlob(out), uid)
    assert.equal(saved.vectors[model].size, n)
    const t = performance.now()
    const restored = await worker.evaluate(async (uid) => {
      const db = await new Promise((resolve) => {
        const req = indexedDB.open('biliseek')
        req.onsuccess = () => resolve(req.result)
      })
      const tx = db.transaction(['vectors', 'meta'])
      const meta = tx.objectStore('meta').get(uid)
      const vectors = tx.objectStore('vectors').getAll(IDBKeyRange.bound([uid], [uid, []]))
      await new Promise((resolve) => {
        tx.oncomplete = resolve
      })
      const n = vectors.result.length
      db.close()
      return [meta.result.videos.length, n]
    }, uid)
    assert.deepEqual(restored, [n, n])
    console.log(
      JSON.stringify({
        n,
        importMs,
        bytes: blob.size,
        queryMedianMs: totals,
        dbReadMs: Math.round(performance.now() - t),
      })
    )
  }
}
