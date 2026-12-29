import type { Folder } from '../types.ts'
import { element } from './cards.ts'

export function setupScope(panel: HTMLElement, signal: AbortSignal, refresh: () => void) {
  const scope = panel.querySelector<HTMLButtonElement>('#biliseek-scope')!
  const checks = panel.querySelector<HTMLElement>('#biliseek-folders')!
  const selected = new Set<string>()
  // 顶层弹出框不会被悬浮面板裁切。视口下方空间不足时向上展开。
  function placeFolders() {
    const rect = scope.getBoundingClientRect()
    const { clientWidth, clientHeight } = document.documentElement
    const below = clientHeight - rect.bottom
    const upward = below < 250 && rect.top > below
    const width = Math.min(260, clientWidth * 0.7)
    checks.style.width = width + 'px'
    checks.style.left = Math.max(8, Math.min(rect.left, clientWidth - width - 8)) + 'px'
    checks.style.top = upward ? 'auto' : rect.bottom + 6 + 'px'
    checks.style.bottom = upward ? clientHeight - rect.top + 6 + 'px' : 'auto'
    checks.style.maxHeight = Math.min(330, (upward ? rect.top : below) - 14) + 'px'
  }
  checks.addEventListener('beforetoggle', event => {
    if ((event as ToggleEvent).newState === 'open') placeFolders()
  })
  checks.addEventListener('toggle', () => {
    if (!checks.matches(':popover-open') && document.activeElement === document.body)
      scope.focus({ preventScroll: true })
  })
  checks.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      checks.hidePopover()
      scope.focus({ preventScroll: true })
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const items = [all, ...boxes]
    const index = items.indexOf(event.target as HTMLInputElement)
    if (index < 0) return
    event.preventDefault()
    const step = event.key === 'ArrowDown' ? 1 : -1
    items[(index + step + items.length) % items.length].focus()
  }
  function reposition() {
    if (checks.matches(':popover-open')) placeFolders()
  }
  window.addEventListener('scroll', reposition, { capture: true, signal })
  window.addEventListener('resize', reposition, { signal })
  panel.addEventListener('scroll', reposition, { signal })

  function checkbox(label: string, value: string) {
    const row = element('label')
    const box = element('input')
    box.type = 'checkbox'
    box.value = value
    row.append(box, element('span', '', label))
    checks.append(row)
    return box
  }
  let all: HTMLInputElement
  let boxes: HTMLInputElement[]
  function updateScope() {
    all.checked = !selected.size
    scope.textContent = selected.size ? '已选 ' + selected.size + ' 个收藏夹' : '全部收藏夹'
  }
  function loadFolders(folders: Folder[]) {
    checks.replaceChildren()
    all = checkbox('全部已索引收藏夹', '')
    all.autofocus = true
    boxes = folders.map((folder) => {
      const box = checkbox(folder.title, folder.id)
      box.checked = selected.has(folder.id)
      return box
    })
    updateScope()
  }
  checks.onchange = (event) => {
    const target = event.target as HTMLInputElement
    if (target === all) {
      selected.clear()
      boxes.forEach((box) => {
        box.checked = false
      })
    } else if (target.checked) selected.add(target.value)
    else selected.delete(target.value)
    updateScope()
    refresh()
  }

  function show(visible: boolean) {
    scope.hidden = !visible
    if (!visible && checks.matches(':popover-open')) checks.hidePopover()
  }
  return { button: scope, selected, loadFolders, show }
}
