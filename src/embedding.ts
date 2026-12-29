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

class ModelError extends Error {
  status: number
  retryAfter: number

  constructor(message: string, status: number, retryAfter: number) {
    super(message)
    this.status = status
    this.retryAfter = retryAfter
  }
}

interface Dispatch {
  reserve(): Promise<void>
  postpone(ms: number): void
}

async function request(p: Profile, texts: string[], dim: number | undefined, timeout: number) {
  const url = base(p.url)
  const endpoint = url.endsWith('/embeddings') ? url : url + '/embeddings'
  const signal = AbortSignal.timeout(timeout)
  let rows
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json', ...(p.key ? { Authorization: 'Bearer ' + p.key } : {}) },
      body: JSON.stringify({ model: p.model, input: texts, encoding_format: 'float' }),
    })
    if (!response.ok) {
      const retry = response.headers.get('Retry-After')
      const ms = retry && !Number.isFinite(+retry) ? Date.parse(retry) - Date.now() : Number(retry) * 1000
      throw new ModelError(
        '向量接口 HTTP ' + response.status + '，请核对服务地址、授权、模型或批量大小',
        response.status,
        Math.max(0, ms || 0)
      )
    }
    rows = (await response.json()).data
  } catch (error) {
    if (error instanceof ModelError) throw error
    if (signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError'))
      throw new ModelError('模型请求超时，服务端可能已处理本批，重试可能重复计费', 0, 0)
    if (error instanceof TypeError)
      throw new ModelError('无法连接向量接口，请检查网络、地址和扩展的访问权限', 0, 0)
    throw error
  }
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

export async function embed(p: Profile, texts: string[], dim?: number, retries = 2, dispatch?: Dispatch) {
  for (let attempt = 0; ; attempt++) {
    if (dispatch) await dispatch.reserve()
    try {
      return await request(p, texts, dim, 25000)
    } catch (error) {
      if (!(error instanceof ModelError) || (error.status !== 429 && error.status < 500)) throw error
      const backoff = 1000 * 2 ** attempt
      const delay = Math.max(error.retryAfter, backoff) + Math.random() * backoff * 0.25
      const limited = error.status === 429 || error.retryAfter > 0
      if (limited) dispatch?.postpone(delay)
      if (attempt >= retries) throw error
      check(error.retryAfter <= 20000, '服务限流，请在 ' + Math.ceil(error.retryAfter / 1000) + ' 秒后继续')
      if (!limited || !dispatch) await wait(delay)
    }
  }
}

interface QueryState {
  failures: number
  until: number
  reason: string
  running: Map<string, Promise<Float32Array>>
}

const queries = new Map<string, QueryState>()

function cooldownError(state: QueryState) {
  const seconds = Math.ceil((state.until - Date.now()) / 1000)
  return new Error(state.reason + '，请在 ' + seconds + ' 秒后按回车重试')
}

export function resetQueryFailures() {
  // 旧凭据的在途请求只会更新原状态，不会重新熔断新配置。
  queries.clear()
}

export async function queryEmbedding(uid: string, id: string, p: Profile, text: string, dim: number) {
  const model = uid + ':' + id
  if (!queries.has(model)) queries.set(model, { failures: 0, until: 0, reason: '', running: new Map() })
  const state = queries.get(model)!
  const key = [uid, id, dim, await hash(text)].join(':')
  const cached = await get<Float32Array>(key, 'cache')
  if (cached?.length === dim) return cached
  if (state.until > Date.now()) throw cooldownError(state)
  const { running } = state
  if (!running.has(key)) {
    const task = request(p, [text], dim, 4000)
      .catch((error) => {
        if (error instanceof ModelError) {
          const blocked = [401, 402, 403, 429].includes(error.status)
          const temporary = !error.status || error.status === 408 || error.status >= 500
          state.failures = temporary ? state.failures + 1 : 0
          if (blocked || state.failures >= 2) {
            const delay = Math.max(error.retryAfter, blocked ? 30000 : 15000)
            state.until = Math.max(state.until, Date.now() + delay)
            state.failures = 0
            state.reason = error.message
            throw cooldownError(state)
          }
        }
        throw error
      })
      .then(async ([v]) => {
        state.failures = 0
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
  // 仅串行分配发送时刻，不等待前一个请求返回。排队和重试均重新检查共享限流时间。
  let queue = Promise.resolve()
  const dispatch: Dispatch = {
    reserve() {
      queue = queue.then(async () => {
        while (!failure) {
          if (Date.now() < nextAt) {
            await report('等待调用额度')
            await wait(Math.min(4000, nextAt - Date.now()))
            continue
          }
          await report('生成向量')
          if (failure || Date.now() < nextAt) continue
          nextAt = Date.now() + interval
          return
        }
        throw failure
      })
      return queue
    },
    postpone(ms) {
      nextAt = Math.max(nextAt, Date.now() + ms)
    },
  }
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
          const chunk = entries.slice(offset, offset + batch)
          const res = await embed(
            p,
            chunk.map(([, s]) => s),
            dim,
            2,
            dispatch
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
