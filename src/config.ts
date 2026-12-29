import type { DavConfig } from './types.ts'
export interface Profile {
  name: string
  url: string
  key: string
  model: string
  batch: number
  concurrency: number
  rpm: number
}
export interface Settings {
  profiles: Profile[]
  selected: string
  active: string
  allowed: string[] | null
  debug: boolean
  autoEmbed: boolean
  confirmed: string[]
  dav: DavConfig
  davOn: boolean
  autoBackup: boolean
  days: number
}
export const blankProfile: Profile = {
  name: '',
  url: '',
  key: '',
  model: '',
  batch: 16,
  concurrency: 2,
  rpm: 60,
}
export const defaults: Settings = {
  profiles: [],
  selected: '',
  active: '',
  allowed: null,
  debug: false,
  autoEmbed: false,
  confirmed: [],
  dav: { url: '', username: '', password: '' },
  davOn: false,
  autoBackup: true,
  days: 7,
}

export async function settings(uid: string): Promise<Settings> {
  const key = 'settings:' + uid
  const data = await chrome.storage.local.get([key, 'profiles'])
  return {
    ...defaults,
    ...(data[key] as Partial<Settings>),
    profiles: (data.profiles as Profile[] | undefined) ?? [],
  }
}
export async function saveSettings(uid: string, settings: Settings) {
  const { profiles, ...local } = settings
  await chrome.storage.local.set({ ['settings:' + uid]: local, profiles })
}
export async function hash(s: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
}
export function base(raw: string) {
  const url = new URL(raw.trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('接口地址仅允许 HTTP(S)，请移除账号、密码及查询参数')
  return url.href.replace(/\/+$/, '')
}
export const modelId = (p: Profile) => hash(base(p.url) + '\n' + p.model.trim())
export async function profile(s: Settings, id: string) {
  for (const p of s.profiles) if ((await modelId(p)) === id) return p
}
