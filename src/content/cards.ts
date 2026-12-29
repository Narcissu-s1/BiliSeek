import type { SearchHit, Video } from '../types.ts'

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60)
  const two = (n: number) => String(n).padStart(2, '0')
  return (minutes >= 60 ? Math.floor(minutes / 60) + ':' : '') + two(minutes % 60) + ':' + two(seconds % 60)
}

function history(video: Video, folders: string[]) {
  const details = element('details', 'biliseek-history')
  const names = [...new Set([...folders, ...(video.previousFolders ?? [])])]
  const copy = element('button', '', '复制标题和 BV 号')
  copy.type = 'button'
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText([video.title, video.bvid].filter(Boolean).join('\n'))
      copy.textContent = '已复制'
    } catch {
      copy.textContent = '复制失败，请手动选择'
    }
  }
  details.append(
    element('summary', '', '查看历史简介'),
    element('div', '', video.bvid),
    element('div', '', '原收藏夹 · ' + (names.join('、') || '未记录')),
    element('div', 'biliseek-intro', video.intro || '未记录简介'),
    copy
  )
  return details
}

export function card(hit: SearchHit, debug: boolean, folders: Map<string, string>) {
  const { video, highlights, scores } = hit
  const item = element('article', 'biliseek-card')
  const cover = element('div', 'biliseek-cover')
  const link = element('a', 'biliseek-link')
  link.href = 'https://www.bilibili.com/video/' + encodeURIComponent(video.bvid)
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.setAttribute('aria-label', video.title || video.bvid)
  const title = link.cloneNode(false) as HTMLAnchorElement
  title.className = 'biliseek-title'
  title.title = video.title
  const thumb = element('div', 'biliseek-thumbnail')
  thumb.textContent = video.status === 'invalid' ? '视频已失效' : '暂无封面'
  // 仅从 B 站图片域加载封面，导入的备份不能指定任意跟踪地址。
  if (/^(?:https?:)?\/\/(?:[\w-]+\.)*hdslb\.com\//i.test(video.cover)) {
    const image = element('img')
    image.alt = ''
    image.loading = 'lazy'
    image.referrerPolicy = 'no-referrer'
    image.src = video.cover.replace(/^(https?:)?\/\//, 'https://')
    image.onerror = () => image.remove()
    thumb.append(image)
  }
  link.append(thumb)
  if (video.duration > 0) link.append(element('span', 'biliseek-duration', duration(video.duration)))
  cover.append(link)
  let pos = 0
  for (const [start, end] of highlights) {
    title.append(video.title.slice(pos, start), element('mark', '', video.title.slice(start, end)))
    pos = end
  }
  title.append(video.title.slice(pos) || (!video.title ? video.bvid : ''))
  item.append(cover, title)
  if (video.author) item.append(element('div', 'biliseek-byline', video.author))
  const names = video.folders.filter(id => folders.has(id)).map(id => folders.get(id)!)
  if (video.status !== 'active') item.append(history(video, names))
  else if (names.length) {
    const pick = element('label', 'biliseek-pick')
    const box = element('input')
    box.type = 'checkbox'
    box.value = video.bvid
    box.setAttribute('aria-label', '选择 ' + (video.title || video.bvid))
    pick.append(box)
    cover.append(pick)
    item.append(element('div', 'biliseek-membership', names.join('、')))
  }
  if (debug && scores) {
    const details = element('details', 'biliseek-scores')
    details.append(element('summary', '', '检索评分'))
    for (const [key, value] of Object.entries(scores)) {
      const formatted = typeof value === 'number' ? Number(value.toFixed(5)) : value
      details.append(element('div', '', key + '  ' + (formatted ?? '—')))
    }
    item.append(details)
  }
  return item
}
