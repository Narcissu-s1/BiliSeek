import { makeBackup } from './backup-format.ts'
import { loadSnapshot } from './db.ts'

// 只有扩展后台可以请求 Blob URL，使用完毕后立即撤销。
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab || message?.target !== 'offscreen') return
  if (message.type === 'backup-revoke') {
    URL.revokeObjectURL(message.url)
    respond({ ok: true })
    return
  }
  if (message.type !== 'backup-url' || !/^\d+$/.test(message.uid)) return
  loadSnapshot(message.uid)
    .then(makeBackup)
    .then((blob) => {
      respond({ url: URL.createObjectURL(blob), size: blob.size })
    })
    .catch((error) => respond({ error: String(error) }))
  return true
})
