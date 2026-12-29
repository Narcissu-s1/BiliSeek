export function spaceUid() {
  return location.pathname.match(/^\/(\d+)\/favlist\/?$/)?.[1]
}

// 只接入收藏列表自己的搜索框，不碰顶部全站搜索和空间导航搜索。
export function findNative() {
  const main = document.querySelector<HTMLElement>('.fav-list-main')
  const header = main?.querySelector<HTMLElement>(':scope > .fav-list-header')
  const input = header?.querySelector<HTMLInputElement>(
    'input.fav-list-header-filter__search, .fav-list-header-filter__search input'
  )
  if (!main || !header || !input || input.disabled || input.readOnly) return
  if (!input.checkVisibility({ checkVisibilityCSS: true })) return
  return { main, header, input }
}

export type Native = ReturnType<typeof findNative>

export function bindInput(
  root: HTMLElement,
  input: HTMLInputElement,
  signal: AbortSignal,
  connected: () => boolean,
  preview: () => void,
  submit: () => void,
  closePanel: () => void
) {
  const events = { capture: true, signal }
  let composing = false
  // 在原生组件之前截取事件。退出时恢复原值，Vue 的原生查询状态保持不变。
  const wrapper = input.closest('.vui_input, .fav-list-header-filter__search:not(input)')
  for (const type of [
    'beforeinput',
    'input',
    'search',
    'change',
    'keydown',
    'keyup',
    'keypress',
    'compositionstart',
    'compositionend',
  ]) {
    root.addEventListener(
      type,
      (event) => {
        if (event.target !== input || !connected()) return
        event.stopImmediatePropagation()
        if (type === 'compositionstart') composing = true
        if (type === 'compositionend') composing = false
        if (type === 'input' || type === 'compositionend') {
          if (!composing && !(event as InputEvent).isComposing) preview()
        }
        if (type !== 'keydown') return
        const key = event as KeyboardEvent
        if (composing || key.isComposing || key.keyCode === 229) return
        if (key.key === 'Enter') {
          key.preventDefault()
          submit()
        } else if (key.key === 'Escape') {
          key.preventDefault()
          if (input.value) {
            input.value = ''
            preview()
          } else closePanel()
        }
      },
      events
    )
  }
  input.form?.addEventListener(
    'submit',
    (event) => {
      if (!connected()) return
      event.preventDefault()
      event.stopImmediatePropagation()
      submit()
    },
    events
  )
  wrapper?.addEventListener(
    'click',
    (event) => {
      if (!connected()) return
      const target = event.target as Element
      if (!target.closest('.vui_input__suffix, button[type=submit]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (target.closest('.vui_input-clear')) {
        input.value = ''
        preview()
      } else submit()
    },
    events
  )
}
