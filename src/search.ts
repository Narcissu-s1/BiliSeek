import type { SearchHit, SearchRequest, SearchResult, VectorPair, Video } from './types.ts'

const words = new Intl.Segmenter('zh', { granularity: 'word' })
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })

// 只清理发给模型的简介，标题和本地关键词索引仍使用原文。
export function cleanIntro(raw: string): string {
  const lines = new Set<string>()
  for (const line of raw.split(/\r?\n/)) {
    const text = line
      .replace(/(?:https?:\/\/|www\.)[^\s<>，。！？、；【】（）]+/giu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!text || /^[\s\p{P}]+$/u.test(text)) continue
    if (
      /^(?:商务合作|广告合作|商务联系|合作邮箱|商务邮箱|粉丝群|加群|购买链接|推广链接|往期视频推荐)(?:$|[：:，,\s]|请联系|见下方)/u.test(
        text
      )
    )
      continue
    if (
      /^(?:喜欢(?:的(?:话|朋友)?)?|如果喜欢|看完)?[，, ]*(?:记得|请|求|别忘了|欢迎|麻烦大家)?[一键 ]*(?:三连|点赞[、， ]*投币[、， ]*收藏|关注我)[哦呀啊吧啦~～!！。\s]*$/u.test(
        text
      )
    )
      continue
    lines.add(text)
  }
  return [...lines].join('\n')
}

function fold(input: string): string {
  return input.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
}

export function parseQuery(input: string) {
  const positive: string[] = []
  const must: string[] = []
  const exclude: string[] = []
  const terms = new Set<string>()
  const normalized = input.normalize('NFKC').replace(/[“”]/gu, '"')
  for (const match of normalized.matchAll(/(-?)(?:"([^"]*)"|([^"\s]+))/gu)) {
    const literal = match[2] !== undefined
    const raw = (match[2] ?? match[3]).trim()
    const token = fold(raw)
    if (!token) continue
    if (match[1]) {
      exclude.push(token)
      continue
    }
    positive.push(raw)
    if (literal) must.push(token)
    terms.add(token)
    // 型号与代码专名保持整体，中文长词同时保留分词匹配。
    if (!literal && /\p{Script=Han}/u.test(token)) {
      for (const part of words.segment(token)) {
        if (part.isWordLike && part.segment.length > 1) terms.add(part.segment)
      }
    }
  }
  return { positive: positive.join(' '), must, exclude, terms: [...terms] }
}

export function queryText(input: string): string {
  return parseQuery(input).positive
}

type Document = { video: Video; title: string; intro: string; body: string }
type Match = {
  doc: Document
  keyword: number
  coverage: number
  exact: boolean
  titleSim: number | null
  combinedSim: number | null
  semantic: number | null
  semanticRank: number | null
  keywordRank: number | null
  lexicalPart: number
  semanticPart: number
  score: number
}

function contains(doc: Document, term: string): boolean {
  return doc.title.includes(term) || doc.intro.includes(term)
}

function frequency(text: string, term: string): number {
  let count = 0
  let index = text.indexOf(term)
  while (index >= 0 && count < 12) {
    count++
    index = text.indexOf(term, index + term.length)
  }
  return count
}

// 仅给评分使用。保留分隔符，免得移除话题后把前后两段文字拼成一次命中。
function introBody(raw: string, intro: string): string {
  if (!intro.includes('#')) return intro
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?<![a-z0-9])#[\p{L}\p{M}\p{N}_-]+(?:#+[\p{L}\p{M}\p{N}_-]+)*#*/gu, '\0')
    .replace(/\s+/gu, '')
}

// 同一字段内多个词离得越近，奖励越高。完整短语优先，话题不参与位置奖励。
function proximity(text: string, parts: string[]): number {
  if (parts.length < 2) return 0
  let start = text.length
  let end = 0
  let length = 0
  for (const part of parts) {
    const at = text.indexOf(part)
    if (at < 0) return 0
    start = Math.min(start, at)
    end = Math.max(end, at + part.length)
    length += part.length
  }
  return 1 / (1 + Math.max(0, end - start - length) / 8)
}

function scoreKeywords(matches: Match[], terms: string[], full: string) {
  const count = matches.length
  const hits = new Uint32Array(count)
  const frequencies = new Float64Array(count)
  const avgTitle = Math.max(1, matches.reduce((n, m) => n + m.doc.title.length, 0) / count)
  const avgBody = Math.max(1, matches.reduce((n, m) => n + m.doc.body.length, 0) / count)
  for (const term of terms) {
    let documents = 0
    for (let i = 0; i < count; i++) {
      const { title, intro, body } = matches[i].doc
      const titleTf = frequency(title, term)
      const introTf = frequency(intro, term)
      const bodyTf = body === intro || !introTf ? introTf : Math.min(introTf, frequency(body, term))
      // 先按字段长度校正，再做 BM25 词频饱和。重复堆叠同一话题只计一次。
      frequencies[i] =
        (3 * titleTf) / (0.75 + (0.25 * title.length) / avgTitle) +
        bodyTf / (0.8 + (0.2 * body.length) / avgBody) +
        (introTf > bodyTf ? 0.3 : 0)
      if (frequencies[i]) documents++
    }
    if (!documents) continue
    const idf = Math.log(1 + (count - documents + 0.5) / (documents + 0.5))
    for (let i = 0; i < count; i++) {
      const tf = frequencies[i]
      if (!tf) continue
      hits[i]++
      matches[i].keyword += (idf * (tf * 2.2)) / (tf + 1.2)
    }
  }
  const parts = terms.filter((term) => term !== full)
  for (let i = 0; i < count; i++) {
    const hit = matches[i]
    if (!hits[i]) continue
    const { title, body } = hit.doc
    hit.coverage = hit.exact ? 1 : hits[i] / terms.length
    hit.keyword *= 1 + hit.coverage
    if (title.includes(full)) hit.keyword *= 1.6
    else if (body.includes(full)) hit.keyword *= 1.25
    else hit.keyword *= 1 + Math.max(0.3 * proximity(title, parts), 0.15 * proximity(body, parts))
  }
}

// 型号更依赖字面，长描述更依赖语义。只有零散分词命中时，避免把它放大到满分。
function semanticWeight(full: string, quoted: boolean, best: Match | undefined, hasSemantic: boolean) {
  if (!hasSemantic) return 0
  if (!best) return 1
  const model = /^[a-z0-9.+#_/-]+$/.test(full) && /[0-9+#]/.test(full)
  let weight = model ? 0.2 : 0.55 + Math.min(0.3, Math.max(0, full.length - 4) * 0.025)
  if (quoted) weight = Math.min(weight, 0.4)
  // 关键词第一名也可能只命中一个分词。按覆盖率折减整路权重，避免相对第一被当作完整命中。
  return 1 - (1 - weight) * best.coverage
}

// 两路都保留 75% 归一化分数与 25% 倒数名次；并列得分共用名次。
function rankScore(normalized: number, rank: number): number {
  const k = 20
  return 0.75 * normalized + (0.25 * (k + 1)) / (k + rank)
}

// 查询与文档向量已在模型入口归一化，余弦相似度只需点积。
function cosine(query: Float32Array, document: Float32Array): number | null {
  if (!query.length || query.length !== document.length) return null
  let sum = 0
  for (let i = 0; i < query.length; i++) sum += query[i] * document[i]
  return Number.isFinite(sum) ? Math.max(-1, Math.min(1, sum)) : null
}

// 同一批候选先估计背景分布，再寻找头部明显的分数断层。
// 滑块只改变阈值，拉宽时不会排除本来已入选的条目。
function threshold(sorted: Match[], looseness: number): number {
  const n = sorted.length
  const loose = Math.max(0, Math.min(100, looseness)) / 100
  const floor = 0.55 * (1 - loose) + 0.01
  if (n < 6) return floor
  const best = sorted[0].semantic!
  const median = sorted[Math.floor(n / 2)].semantic!
  const lower = sorted[Math.floor(n * 0.75)].semantic!
  const background = median + (median - lower) * 1.7
  let boundary = Math.min(best - 0.05, background)
  let gap = 0.09
  for (let i = 1; i <= Math.min(30, Math.floor(n / 2)); i++) {
    const upperScore = sorted[i - 1].semantic!
    const lowerScore = sorted[i].semantic!
    if (upperScore - lowerScore > gap) {
      gap = upperScore - lowerScore
      boundary = Math.max(boundary, (upperScore + lowerScore) / 2)
    }
  }
  const adaptive = loose < 0.5 ? boundary + (best - boundary) * (0.5 - loose) : boundary * (2 - loose * 2)
  return Math.max(floor, adaptive)
}

function highlight(title: string, terms: string[]): [number, number][] {
  // NFKC 可把一个字符展开成多个码元。用字素边界映射回原标题，避免割裂组合字符。
  let text = ''
  const starts: number[] = []
  const ends: number[] = []
  for (const { segment, index } of graphemes.segment(title)) {
    const fragment = fold(segment)
    text += fragment
    for (let i = 0; i < fragment.length; i++) {
      starts.push(index)
      ends.push(index + segment.length)
    }
  }
  const ranges: [number, number][] = []
  for (const term of terms) {
    let at = text.indexOf(term)
    while (at >= 0) {
      ranges.push([starts[at], ends[at + term.length - 1]])
      at = text.indexOf(term, at + term.length)
    }
  }
  ranges.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const range of ranges) {
    const previous = merged.at(-1)
    if (previous && previous[1] >= range[0]) previous[1] = Math.max(previous[1], range[1])
    else merged.push(range)
  }
  return merged
}

export class SearchEngine {
  private docs: Document[]

  constructor(videos: Video[]) {
    const unique = new Map<string, Video>()
    for (const video of videos) {
      const other = unique.get(video.bvid)
      if (!other) unique.set(video.bvid, video)
      else {
        const newest = video.updatedAt > other.updatedAt ? video : other
        unique.set(video.bvid, { ...newest, folders: [...new Set([...other.folders, ...video.folders])] })
      }
    }
    this.docs = [...unique.values()].map((video) => {
      const title = fold(video.title)
      const intro = fold(video.intro)
      return { video, title, intro, body: introBody(video.intro, intro) }
    })
  }

  search(req: SearchRequest, queryVector?: Float32Array, vectors?: Map<string, VectorPair>): SearchResult {
    const { positive, must, exclude, terms } = parseQuery(req.text)
    const full = fold(positive)
    const folders = new Set(req.folders)
    const semantic = !!(positive && req.mode !== 'keyword' && queryVector && vectors)
    const lexical = !!positive && (!semantic || req.mode === 'mixed')
    const matches: Match[] = []
    for (const doc of this.docs) {
      const { video } = doc
      if (video.status !== req.status) continue
      if (folders.size && !video.folders.some((id) => folders.has(id))) continue
      if (must.some((term) => !contains(doc, term)) || exclude.some((term) => contains(doc, term))) continue
      const pair = semantic ? vectors!.get(video.bvid) : undefined
      const titleSim = pair ? cosine(queryVector!, pair.title) : null
      const combinedSim =
        pair && pair.combined !== pair.title ? cosine(queryVector!, pair.combined) : titleSim
      const similarity =
        titleSim === null || combinedSim === null
          ? null
          : 0.75 * Math.max(titleSim, combinedSim) + 0.25 * Math.min(titleSim, combinedSim)
      matches.push({
        doc,
        titleSim,
        combinedSim,
        semantic: similarity,
        exact: !!full && contains(doc, full),
        keyword: 0,
        coverage: 0,
        keywordRank: null,
        semanticRank: null,
        lexicalPart: 0,
        semanticPart: 0,
        score: 0,
      })
    }

    if (lexical && matches.length) scoreKeywords(matches, terms, full)
    const keywordHits = matches.filter((m) => m.keyword > 0).sort((a, b) => b.keyword - a.keyword)
    keywordHits.forEach((m, i) => {
      const prev = keywordHits[i - 1]
      m.keywordRank = prev?.keyword === m.keyword ? prev.keywordRank! : i + 1
      m.lexicalPart = rankScore(m.keyword / keywordHits[0].keyword, m.keywordRank)
    })
    const vectorHits = matches.filter((m) => m.semantic !== null).sort((a, b) => b.semantic! - a.semantic!)
    const cutoff = threshold(vectorHits, req.looseness)
    // 用全体向量的背景分作基线，避免滑动门槛时重标定已入选结果。
    const best = vectorHits[0]?.semantic ?? 0
    const median = vectorHits[Math.floor(vectorHits.length / 2)]?.semantic ?? 0
    const baseline = vectorHits.length < 6 ? 0 : Math.max(0, Math.min(median, best - 0.1))
    vectorHits.forEach((m, i) => {
      if (m.semantic! < cutoff) return
      const prev = vectorHits[i - 1]
      m.semanticRank = prev?.semantic === m.semantic ? prev.semanticRank! : i + 1
      const normalized = Math.max(0, m.semantic! - baseline) / (best - baseline)
      m.semanticPart = rankScore(normalized, m.semanticRank)
    })
    const mixed = semantic && lexical
    const alpha = semanticWeight(full, must.length > 0, keywordHits[0], !!vectorHits[0]?.semanticRank)
    const selected = matches.filter((m) => !positive || m.semanticRank || m.keywordRank)
    for (const item of selected) {
      if (mixed) item.score = (1 - alpha) * item.lexicalPart + alpha * item.semanticPart
      else item.score = semantic ? item.semantic! : item.keyword
    }
    selected.sort((a, b) => b.score - a.score || b.doc.video.favTime - a.doc.video.favTime)
    const page = selected.slice(req.offset, req.offset + req.limit)
    const hits = page.map((m, i): SearchHit => {
      const video = m.doc.video
      const result: SearchHit = { video, highlights: terms.length ? highlight(video.title, terms) : [] }
      if (req.debug) {
        result.scores = {
          标题相似度: m.titleSim,
          组合相似度: m.combinedSim,
          语义得分: m.semantic,
          语义阈值: semantic ? cutoff : null,
          语义排名: m.semanticRank,
          关键词得分: m.keyword,
          关键词覆盖率: m.coverage,
          关键词排名: m.keywordRank,
          精确命中: Number(m.exact),
          ...(mixed
            ? {
                关键词融合分: m.lexicalPart,
                语义融合分: m.semanticPart,
                语义权重: alpha,
                关键词权重: 1 - alpha,
              }
            : {}),
          综合得分: m.score,
          最终排名: req.offset + i + 1,
        }
      }
      return result
    })
    return { total: selected.length, hits, semanticUsed: semantic }
  }
}
