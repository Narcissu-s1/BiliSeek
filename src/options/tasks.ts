import { alertText, click, dismissAlert, el, fail, input, message, set } from './ui.ts'
import type { CleanupKind } from '../cleanup.ts'
import type { Folder } from '../types.ts'

interface Progress {
  message: string
  current?: number
  total?: number
}
interface Job extends Progress {
  action: string
  model: string
  state: string
}

export function setupTasks(uid: string, refresh: () => Promise<void>, canBuild: () => boolean, selected: () => string) {
  let current: Job | undefined
  let busy = false
  let ownTask = false
  let revision = 0
  let cleanToken = ''
  let cleanPhase: 'preview' | 'execute' | 'watch' | '' = ''
  let stoppingClean = false
  let cleanupProgress: (Progress & { kind: CleanupKind }) | undefined
  let locked: boolean | undefined

  function drawActions() {
    const running = busy || !!cleanPhase
    const job = current
    const resumable = job && ['increment', 'verify', 'full', 'build'].includes(job.action)
    el('pause').hidden = !!cleanPhase || !running || !resumable
    el('resume').hidden = !!(running || !resumable || job?.state === 'done')
    set('task', job?.message || '暂无任务')
    el('task').classList.toggle('error', job?.state === 'failed')
    el('taskBar').hidden = !running && el('resume').hidden
    const progress = cleanPhase ? cleanupProgress : job
    const text = stoppingClean ? '正在停止，已发出的请求可能仍会完成。' : progress?.message || '准备中…'
    set('taskMessage', text)
    el('taskMessage').title = text
    el('taskMessage').classList.toggle('error', !cleanPhase && job?.state === 'failed')
    const bar = el('taskProgress') as HTMLProgressElement
    bar.hidden = !running
    if (progress?.total && progress.current != null) {
      bar.max = progress.total
      bar.value = progress.current
    } else bar.removeAttribute('value')
    lockControls()
    el('stopClean').hidden = !cleanPhase
    input('stopClean').disabled = stoppingClean
    set('stopClean', cleanPhase === 'preview' ? '取消预览' : '停止后续操作')
    const deleting = cleanupProgress?.kind === 'delete'
    input('cleanCancel').disabled = stoppingClean || deleting
    if (deleting) return
    set('cleanPreview', cleanToken ? '重新预览' : '预览失效收藏')
    el('cleanExecute').hidden = !cleanToken
    el('cleanCancel').hidden = !cleanPhase && !cleanToken
    set('cleanCancel', cleanPhase === 'preview' ? '取消预览' : cleanToken ? '取消' : '停止后续操作')
  }

  function lockControls(rebuilt = false) {
    const running = busy || !!cleanPhase
    if (!rebuilt && locked === running) return
    locked = running
    for (const id of [
      'sync',
      'full',
      'read',
      'all',
      'none',
      'backupNow',
      'dav',
      'restore',
      'testProfile',
      'testDav',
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
    input('build').disabled = running || !canBuild()
    for (const node of document.querySelectorAll<HTMLInputElement>('#folders input, #indexes button'))
      node.disabled = running
  }
  function cleanReport(text: string, error = false) {
    set('cleanReport', text)
    el('cleanReport').hidden = !text
    el('cleanReport').classList.toggle('error', error)
    el('cleanReport').scrollTop = 0
  }
  async function clean(execute: boolean) {
    if (busy || cleanPhase || (execute && !cleanToken)) return
    dismissAlert()
    const token = cleanToken
    cleanToken = ''
    cleanPhase = execute ? 'execute' : 'preview'
    drawActions()
    cleanReport(execute ? '正在清理失效收藏…' : '正在检查所有收藏夹…')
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
          await refresh()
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
      cleanupProgress = undefined
      cleanPhase = ''
      stoppingClean = false
      drawActions()
    }
  }
  click('cleanPreview', () => clean(false))
  click('cleanExecute', () => clean(true))
  async function cancelClean() {
    if (!cleanPhase) {
      cleanToken = ''
      drawActions()
      await message('cleanCancel', { kind: 'clean' })
      return cleanReport('')
    }
    stoppingClean = true
    drawActions()
    const kind = cleanupProgress?.kind ?? 'clean'
    if (kind === 'clean') cleanReport('正在停止，已发出的请求可能仍会完成。')
    try {
      await message('cleanCancel', { kind })
    } catch (e) {
      stoppingClean = false
      drawActions()
      fail(e)
    }
  }
  click('cleanCancel', cancelClean)
  click('stopClean', cancelClean)

  function showCleanup(progress: Progress & { busy: boolean; kind: CleanupKind }) {
    if (progress.busy) {
      cleanPhase ||= 'watch'
      cleanupProgress = progress
      if (progress.kind === 'clean' && !stoppingClean) cleanReport(progress.message)
    } else if (cleanPhase === 'watch') {
      cleanPhase = ''
      stoppingClean = false
      cleanupProgress = undefined
      if (progress.kind === 'clean') cleanReport('任务已结束，请重新预览以核对站内收藏。')
      void refresh().catch(fail)
    }
    drawActions()
  }

  chrome.runtime.onMessage.addListener((event, sender) => {
    if (sender.id !== chrome.runtime.id || event.uid !== uid) return
    if (event.type === 'taskProgress') {
      revision++
      current = event.job
      busy = event.busy
      drawActions()
      if (!busy && !ownTask) void refresh().catch(fail)
    } else if (event.type === 'cleanupProgress') {
      revision++
      showCleanup(event)
    }
  })

  async function checkTasks() {
    const start = revision
    const [jobState, cleanup] = await Promise.all([message('job'), message('cleanProgress')])
    if (revision !== start) return
    current = jobState.job
    busy = jobState.busy
    showCleanup(cleanup)
  }

  async function run(action: string, model = '', resume = false) {
    if (busy || ownTask || cleanPhase) throw new Error('已有任务在运行')
    dismissAlert()
    current = { state: 'running', message: '准备中', action, model }
    ownTask = busy = true
    drawActions()
    try {
      const job = await message('run', { action, model, resume })
      alertText(job.message, job.state === 'failed')
    } finally {
      ownTask = false
      await Promise.all([checkTasks(), refresh()])
    }
  }
  click('pause', () => message('pause'))
  click('resume', async () => {
    if (current?.action === 'build' && current.model !== selected())
      throw new Error('模型已更换，请重新确认生成')
    if (current) await run(current.action, current.model, true)
  })
  return { checkTasks, lockControls, run }
}
