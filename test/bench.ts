import { SearchEngine } from '../src/search.ts'
import type { SearchRequest, Video, VectorPair } from '../src/types.ts'

// 固定种子的合成样本，测量已读入内存的本地搜索，不包含采集、网络与模型推理。
const dimension = 1024
let seed = 1234567
function unitVector(similarity: number): Float32Array {
  const data = new Float32Array(dimension)
  data[0] = similarity
  let norm = 0
  for (let i = 1; i < dimension; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    data[i] = seed / 4294967296 - 0.5
    norm += data[i] * data[i]
  }
  const factor = Math.sqrt((1 - similarity * similarity) / norm)
  for (let i = 1; i < dimension; i++) data[i] *= factor
  return data
}

function benchmark(count: number) {
  const videos: Video[] = []
  const vectors = new Map<string, VectorPair>()
  const topics = ['麦克风阵列', '铁路发展史', '声呐实验', '古建筑鉴赏', '矩阵计算', '人工智能']
  const query = unitVector(1)
  for (let i = 0; i < count; i++) {
    const bvid = 'BV' + String(i).padStart(10, '0')
    const topic = topics[i % topics.length]
    videos.push({
      bvid,
      title: topic + '入门教程 第' + i + '期',
      author: '示例作者',
      cover: '',
      duration: 100,
      intro:
        '本期从基本原理和实际应用出发，介绍' +
        topic +
        '的背景。' +
        '包含理论推导、示例演示和常见问题的详细分析。'.repeat(4) +
        (i % 10 === 0 ? '延伸话题：水下声音定位。' : ''),
      status: 'active',
      folders: [String(i % 30)],
      updatedAt: i,
      favTime: i,
    })
    vectors.set(bvid, {
      title: unitVector(i % 6 === 2 ? 0.78 : 0.16 + (i % 200) / 1000),
      combined: unitVector(i % 10 === 0 ? 0.88 : 0.17 + (i % 300) / 1000),
      titleHash: 't' + i,
      combinedHash: 'c' + i,
    })
  }

  const start = performance.now()
  const engine = new SearchEngine(videos)
  const initMs = performance.now() - start
  console.log(
    `合成 ${count} 条，双路 ${dimension} 维 Float32 向量 ${((count * dimension * 8) / 1048576).toFixed(2)} MiB，文本预处理 ${initMs.toFixed(2)} ms`
  )
  for (const mode of ['keyword', 'semantic', 'mixed'] as const) {
    const req: SearchRequest = {
      text: '水下声音定位',
      mode,
      status: 'active',
      folders: [],
      offset: 0,
      limit: 30,
      looseness: 50,
      debug: false,
    }
    const samples: number[] = []
    let total = 0
    for (let i = 0; i < 23; i++) {
      const before = performance.now()
      const result = engine.search(req, query, vectors)
      const elapsed = performance.now() - before
      if (result.hits.length !== 30) throw new Error('首页数量错误')
      total = result.total
      if (i >= 3) samples.push(elapsed)
    }
    samples.sort((a, b) => a - b)
    const p50 = (samples[9] + samples[10]) / 2
    console.log(
      `${mode}：候选 ${total}，20 次热查询 p50 ${p50.toFixed(2)} ms，p95 ${samples[18].toFixed(2)} ms`
    )
  }
}

console.log('Node', process.version, '内存内搜索，不含同步、磁盘读写、模型推理和网络请求')
benchmark(5000)
benchmark(10000)
