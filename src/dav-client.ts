import { base } from './config.ts'
import type { DavConfig } from './types.ts'

export function connection(config: DavConfig, uid?: string) {
  const root = base(config.url) + (uid ? '/BiliSeek-' + uid + '/' : '/')
  const headers = new Headers()
  if (config.username || config.password) {
    const credentials = new TextEncoder().encode(config.username + ':' + config.password)
    headers.set('Authorization', 'Basic ' + btoa(String.fromCharCode(...credentials)))
  }
  return async function request(method: string, path = '', body?: Uint8Array<ArrayBuffer>) {
    const requestHeaders = new Headers(headers)
    if (method === 'PROPFIND') requestHeaders.set('Depth', uid ? '1' : '0')
    if (method === 'PUT') {
      requestHeaders.set('If-None-Match', '*')
      requestHeaders.set('Content-Type', path.endsWith('.zip') ? 'application/zip' : 'application/json')
    }
    const response = await fetch(root + path, {
      method,
      body,
      headers: requestHeaders,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
    })
    if (
      !response.ok &&
      !(method === 'MKCOL' && response.status === 405) &&
      !(method === 'PUT' && response.status === 412)
    ) {
      throw new Error('WebDAV ' + method + ' 失败，HTTP ' + response.status)
    }
    return response
  }
}

export async function readDirectory(request: ReturnType<typeof connection>) {
  const xml = await (await request('PROPFIND')).text()
  if (!/<(?:[\w.-]+:)?multistatus\b/i.test(xml)) throw new Error('WebDAV 未返回目录列表')
  return xml
}

// 探测配置的集合本身，不创建账号目录，也不枚举其中的文件。
export async function testDav(config: DavConfig) {
  const xml = await readDirectory(connection(config))
  if (!/<(?:[\w.-]+:)?collection\b/i.test(xml)) throw new Error('请确认 WebDAV 地址指向可访问的目录')
}
