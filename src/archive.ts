import type { Snapshot } from './types.ts'
import { makeBackup } from './backup-format.ts'
export { makeBackup, readBackup } from './backup-format.ts'
export { syncDav } from './dav.ts'

type BackupRecord = { id: number; name: string; location: string }

// 手动导出和后台备份共用下载路径，只有后台备份参与轮转。
async function downloadBackup(name: string, url: string, size: number) {
  const id = await chrome.downloads.download({
    url,
    filename: name,
    saveAs: false,
    conflictAction: 'uniquify',
  })
  // 按 ID 核对本地下载完成状态和实际大小，未确认前不轮转旧文件。
  for (let attempt = 0; attempt < 240; attempt++) {
    const [file] = await chrome.downloads.search({ id })
    if (!file || file.state === 'interrupted') throw new Error('备份下载中断')
    if (file.state === 'complete') {
      if (file.fileSize !== size) throw new Error('下载的备份文件大小不正确')
      return { id, name, location: file.filename }
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error('等待备份下载超时')
}

export async function exportBackup(data: Snapshot) {
  const uid = data.uid
  if (!/^\d+$/.test(uid)) throw new Error('无效的备份 UID')
  const name = 'BiliSeek-' + uid + '-' + Date.now() + '.zip'
  const blob = await makeBackup(data)
  const url = URL.createObjectURL(blob)
  try {
    return (await downloadBackup(name, url, blob.size)).location
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function saveDownload(uid: string, name: string) {
  const page = 'offscreen.html'
  const existing = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(page)],
  })
  if (!existing.length) {
    await chrome.offscreen.createDocument({
      url: page,
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification: '将本地索引写入 ZIP 下载文件',
    })
  }
  let url = ''
  try {
    const response = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'backup-url', uid })
    if (!response?.url) throw new Error(response?.error || '备份生成失败')
    url = response.url
    return await downloadBackup(name, url, response.size)
  } finally {
    if (url)
      await chrome.runtime.sendMessage({ target: 'offscreen', type: 'backup-revoke', url }).catch(() => {})
    if (!existing.length) await chrome.offscreen.closeDocument().catch(() => {})
  }
}

async function removeOld(uid: string, record: BackupRecord) {
  if (!record.name.startsWith('biliseek-auto-' + uid + '-') || !record.name.endsWith('.zip')) return false
  const [file] = await chrome.downloads.search({ id: record.id })
  if (
    !file?.exists ||
    file.state !== 'complete' ||
    file.byExtensionId !== chrome.runtime.id ||
    file.filename !== record.location ||
    !file.filename.replaceAll('\\', '/').endsWith('/' + record.name)
  )
    return false
  await chrome.downloads.removeFile(record.id)
  return true
}

export async function saveBackup(data: Snapshot): Promise<string> {
  const uid = data.uid
  if (!/^\d+$/.test(uid)) throw new Error('无效的备份 UID')
  const name = 'biliseek-auto-' + uid + '-' + Date.now() + '-' + crypto.randomUUID().slice(0, 8) + '.zip'
  const record = await saveDownload(uid, name)
  // 独立记录新下载，避免清理旧版子目录或授权目录里的备份。
  const key = 'backups:' + uid + ':root'
  const history: BackupRecord[] = ((await chrome.storage.local.get(key))[key] as BackupRecord[]) ?? []
  history.push(record)
  let skipped = false
  while (history.length > 3) {
    const removed = await removeOld(uid, history.shift()!).catch(() => false)
    if (!removed) skipped = true
  }
  await chrome.storage.local.set({ [key]: history })
  return skipped ? record.location + '（无法确认旧文件归属，已跳过清理）' : record.location
}
