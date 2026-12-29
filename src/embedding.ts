import type { Snapshot, Video, VectorPair } from './types.ts'
import { check, wait, reusableTitles, type Progress } from './bili.ts'
import { cleanIntro } from './search.ts'
import { base, hash, type Profile } from './config.ts'
import { get, put, savePairs } from './db.ts'

export function inputs(v: Video) {
  const intro = cleanIntro(v.intro)
  return intro ? [v.title, v.title + '\n' + intro] : [v.title]
}
export function estimate(videos: Video[]) {
  const texts = new Set(videos.flatMap(inputs))
  let tokens = 0
  for (const text of texts)
    tokens += Math.ceil(text.replace(/[\x00-\x7f]+/g, (s) => ' '.repeat(Math.ceil(s.length / 4))).length)
  return { count: videos.length, inputs: texts.size, tokens }
}

export async function embed(p: Profile, texts: string[], dim?: number, retries = 2): Promise<Float32Array[]> {
  const url = base(p.url)
  const endpoint = url.endsWith('/embeddings') ? url : url + '/embeddings'
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
      headers: { 'Content-Type': 'application/json', ...(p.key ? { Authorization: 'Bearer ' + p.key } : {}) },
      body: JSON.stringify({ model: p.model, input: texts, encoding_format: 'float' }),
    }).catch((e: unknown) => {
      if (e instanceof DOMException && e.name === 'TimeoutError')
        throw new Error('模型请求超时，服务端可能已处理本批，重试可能重复计费')
      throw new Error('无法连接向量接口，请检查网络、地址和扩展的访问权限')
    })
    if ((response.status === 429 || response.status >= 500) && attempt < retries) {
      const retry = response.headers.get('Retry-After')
      const seconds = retry ? Number(retry) || Math.ceil((Date.parse(retry) - Date.now()) / 1000) : 0
      check(!(seconds > 20), '服务限流，请在 ' + seconds + ' 秒后继续')
      await wait(1000 * Math.max(seconds || 0, 2 ** attempt))
      continue
    }
    check(response.ok, '向量接口 HTTP ' + response.status + '，请核对服务地址、授权、模型或批量大小')
    const rows = (await response.json()).data
    check(Array.isArray(rows) && rows.length === texts.length, '向量接口返回数量异常')
    const output: Float32Array[] = []
    for (const row of rows) {
      const i = row.index
      check(Number.isInteger(i) && i >= 0 && i < texts.length && !output[i], '返回的向量序号无效')
      const values = row.embedding
      check(
        Array.isArray(values) && values.length > 0 && values.length <= 65536 && values.every(Number.isFinite),
        '返回的向量无效'
      )
      dim ??= values.length
      check(dim === values.length, '当前接口向量维度已变化，请建立新的模型配置或重建索引')
      let sum = 0
      for (const x of values) sum += x * x
      check(Number.isFinite(sum) && sum > 0, '接口返回空向量')
      const norm = Math.sqrt(sum)
      output[i] = Float32Array.from(values, (n: number) => n / norm)
    }
    return output
  }
}

const running = new Map<string, Promise<Float32Array>>()
export async function queryEmbedding(uid: string, id: string, p: Profile, text: string, dim: number) {
  const key = [uid, id, dim, await hash(text)].join(':')
  const cached = await get<Float32Array>(key, 'cache')
  if (cached?.length === dim) return cached
  if (!running.has(key)) {
    const task = embed(p, [text], dim)
      .then(async ([v]) => {
        await put(key, v, 'cache')
        return v
      })
      .finally(() => running.delete(key))
    running.set(key, task)
  }
  return running.get(key)!
}

export async function buildVectors(
  data: Snapshot,
  id: string,
  p: Profile,
  videos: Video[],
  progress: Progress
) {
  const batch = Math.max(1, Math.min(512, Math.floor(p.batch) || 16))
  const interval = 60000 / Math.min(3000, Math.max(1, p.rpm || 60))
  let nextAt = 0,
    count = 0,
    position = 0,
    failure: unknown
  let dim: number | undefined = data.vectors[id]?.values().next().value?.title.length
  const memory = new Map<string, Float32Array>()
  const report = (label: string) => progress(label + ' · ' + count + ' / ' + videos.length, count, videos.length)
  for (const pair of data.vectors[id]?.values() ?? []) {
    memory.set(pair.titleHash, pair.title)
    memory.set(pair.combinedHash, pair.combined)
  }
  async function runner() {
    try {
      while (position < videos.length && !failure) {
        const group = videos.slice(position, position + Math.max(1, Math.floor(batch / 2)))
        position += group.length
        const hashes = new Map<string, string[]>()
        const needed = new Map<string, string>()
        for (const v of group) {
          const text = inputs(v)
          const keys = await Promise.all(text.map(hash))
          const title = reusableTitles.get([data.uid, id, keys[0]].join(':'))
          if (title && (!dim || dim === title.length)) memory.set(keys[0], title)
          hashes.set(v.bvid, keys)
          keys.forEach((key, i) => {
            if (!memory.has(key)) needed.set(key, text[i])
          })
        }
        const entries = Array.from(needed)
        for (let offset = 0; offset < entries.length; offset += batch) {
          const start = Math.max(nextAt, Date.now())
          nextAt = start + interval
          while (start > Date.now() && !failure) {
            await report('等待调用额度')
            await wait(Math.min(4000, start - Date.now()))
          }
          if (failure) return
          await report('生成向量')
          const chunk = entries.slice(offset, offset + batch)
          const res = await embed(
            p,
            chunk.map(([, s]) => s),
            dim
          )
          dim ??= res[0].length
          check(dim === res[0].length, '同一模型响应维度不一致')
          res.forEach((vec, i) => memory.set(chunk[i][0], vec))
        }
        const pairs = new Map<string, VectorPair>()
        for (const [bv, [titleHash, combinedHash = titleHash]] of hashes) {
          pairs.set(bv, {
            titleHash,
            combinedHash,
            title: memory.get(titleHash)!,
            combined: memory.get(combinedHash)!,
          })
        }
        await savePairs(data, id, pairs)
        count += group.length
        await report('生成向量')
      }
    } catch (e) {
      failure = e
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, Math.max(1, p.concurrency || 1)) }, runner))
  if (failure) throw failure
}
