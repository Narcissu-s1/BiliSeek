interface Question {
  title: string
  message: string
  items?: string[]
  confirmLabel: string
  danger?: boolean
  signal?: AbortSignal
}

export function ask(question: Question): Promise<boolean> {
  const { signal } = question
  if (signal?.aborted || document.querySelector('dialog.biliseek-dialog')) return Promise.resolve(false)
  const dialog = document.createElement('dialog')
  dialog.className = 'biliseek-dialog'
  dialog.setAttribute('aria-labelledby', 'biliseek-question')
  dialog.setAttribute('aria-describedby', 'biliseek-description')
  const title = document.createElement('h2')
  title.id = 'biliseek-question'
  title.textContent = question.title
  const description = document.createElement('p')
  description.id = 'biliseek-description'
  description.textContent = question.message
  dialog.append(title, description)
  if (question.items?.length) {
    const list = document.createElement('ul')
    list.tabIndex = 0
    for (const text of question.items) {
      const item = document.createElement('li')
      item.textContent = text
      list.append(item)
    }
    dialog.append(list)
  }
  const actions = document.createElement('div')
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.autofocus = true
  cancel.textContent = '取消'
  const confirm = document.createElement('button')
  confirm.type = 'button'
  confirm.textContent = question.confirmLabel
  confirm.className = 'biliseek-confirm'
  if (question.danger) confirm.classList.add('biliseek-danger')
  actions.append(cancel, confirm)
  dialog.append(actions)
  document.body.append(dialog)
  return new Promise((resolve) => {
    let accepted = false
    const close = () => dialog.close()
    cancel.onclick = close
    confirm.onclick = (event) => {
      // 收藏页与站点共用 DOM，脚本触发的点击不能确认删除。
      if (!event.isTrusted) return
      accepted = true
      close()
    }
    signal?.addEventListener('abort', close, { once: true })
    dialog.onclose = () => {
      signal?.removeEventListener('abort', close)
      dialog.remove()
      resolve(accepted && !signal?.aborted)
    }
    dialog.showModal()
  })
}
