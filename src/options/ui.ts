export const el = (id: string) => document.getElementById(id)!
export const input = (id: string) => el(id) as HTMLInputElement
export const value = (id: string) => input(id).value.trim()
export const set = (id: string, text: string | number) => {
  el(id).textContent = String(text)
}

let uid = ''
export async function message<T = any>(type: string, params: Record<string, unknown> = {}): Promise<T> {
  const reply = await chrome.runtime.sendMessage({ type, uid, ...params })
  if (!reply || reply.error) throw new Error(reply?.error || '后台未响应，请刷新后重试')
  if (type === 'open') uid = reply.uid
  return reply
}

let timer = 0
export function dismissAlert() {
  clearTimeout(timer)
  el('alert').hidden = true
}
el('dismissAlert').onclick = dismissAlert
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !document.querySelector('dialog[open]')) dismissAlert()
})

export function alertText(msg: string, error = false) {
  dismissAlert()
  set('alertMessage', msg)
  el('alert').hidden = !msg
  el('alert').classList.toggle('error', error)
  if (!error) timer = window.setTimeout(dismissAlert, 4800)
}
export function fail(e: unknown) {
  alertText(e instanceof Error ? e.message : String(e), true)
}
export function click(id: string, fn: () => Promise<unknown> | void) {
  el(id).onclick = () => {
    Promise.resolve().then(fn).catch(fail)
  }
}
