import { ask } from '../dialog.ts'
import type { DeleteRequest, Folder, Video } from '../types.ts'

export function setupBatch(
  panel: HTMLElement,
  signal: AbortSignal,
  videos: Map<string, Video>,
  scope: () => Folder[],
  submit: (groups: DeleteRequest['groups']) => Promise<void>
) {
  const results = panel.querySelector<HTMLElement>('#biliseek-results')!
  const batch = panel.querySelector<HTMLButtonElement>('#biliseek-batch')!
  const select = panel.querySelector<HTMLElement>('#biliseek-select')!
  const selectAll = panel.querySelector<HTMLInputElement>('#biliseek-all')!
  const remove = panel.querySelector<HTMLButtonElement>('#biliseek-delete')!
  const feedback = panel.querySelector<HTMLElement>('#biliseek-feedback')!
  let deleting = false
  let revision = 0

  function picks() {
    return [...results.querySelectorAll<HTMLInputElement>('.biliseek-pick input')]
  }

  function render(editing = !select.hidden) {
    const busy = deleting || results.ariaBusy === 'true'
    batch.hidden = !results.querySelector('.biliseek-pick')
    editing = editing && !batch.hidden
    results.classList.toggle('biliseek-editing', editing)
    batch.textContent = editing ? '取消选择' : '批量删除'
    batch.disabled = busy
    if (!editing && select.hidden) return
    select.hidden = remove.hidden = !editing
    const boxes = picks()
    for (const box of boxes) {
      if (!editing) box.checked = false
      box.disabled = busy
    }
    const count = boxes.filter(box => box.checked).length
    selectAll.checked = count > 0 && count === boxes.length
    selectAll.indeterminate = count > 0 && count < boxes.length
    remove.textContent = deleting ? '正在删除…' : '删除所选（' + count + '）'
    remove.ariaBusy = String(deleting)
    remove.disabled = !count || busy
    selectAll.disabled = busy
  }

  batch.onclick = () => render(select.hidden)
  results.onchange = () => render(true)
  selectAll.onchange = () => {
    for (const box of picks()) box.checked = selectAll.checked
    render(true)
  }
  remove.onclick = async () => {
    if (remove.disabled || deleting || results.ariaBusy === 'true') return
    const version = revision
    const chosen = picks().filter(box => box.checked).map(box => videos.get(box.value)!)
    const groups = scope()
      .map(folder => ({
        folderId: folder.id,
        title: folder.title,
        bvids: chosen.filter(video => video.folders.includes(folder.id)).map(video => video.bvid),
      }))
      .filter(group => group.bvids.length)
    if (!groups.length) return
    const items = groups.flatMap(group => [
      '「' + group.title + '」' + group.bvids.length + ' 条',
      ...group.bvids.map(bvid => (videos.get(bvid)!.title || '无标题') + ' · ' + bvid),
    ])
    const confirmed = await ask({
      title: '取消收藏 ' + chosen.length + ' 个视频？',
      message: '将从以下 ' + groups.length + ' 个 B 站收藏夹移除这些视频。其他收藏夹不受影响，站内操作无法撤销。',
      items,
      confirmLabel: '确认取消收藏',
      danger: true,
      signal,
    })
    if (!confirmed || signal.aborted || version !== revision) return
    deleting = true
    render()
    try {
      await submit(groups)
    } catch (error) {
      feedback.textContent = error instanceof Error ? error.message : '删除失败'
    } finally {
      deleting = false
      render()
    }
  }
  function reset() {
    revision++
    render(false)
    feedback.textContent = ''
  }

  function applyRemoved(removed: { folderId: string; bvids: string[] }[]) {
    const folders = new Map(scope().map(folder => [folder.id, folder.title]))
    for (const { folderId, bvids } of removed) {
      for (const bv of bvids) {
        const video = videos.get(bv)!
        video.folders = video.folders.filter(id => id !== folderId)
      }
    }
    // 部分成功时保留仍属于当前范围的卡片，不能把未确认的收藏关系一并移除。
    for (const box of results.querySelectorAll<HTMLInputElement>('.biliseek-pick input:checked')) {
      const item = box.closest('article')!
      const video = videos.get(box.value)!
      const names = video.folders.filter(id => folders.has(id)).map(id => folders.get(id))
      if (names.length) item.querySelector('.biliseek-membership')!.textContent = names.join('、')
      else {
        item.remove()
        videos.delete(box.value)
      }
    }
    reset()
  }
  return { reset, render, feedback, applyRemoved }
}
