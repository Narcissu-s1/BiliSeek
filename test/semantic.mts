import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { inputs, embed } from '../src/embedding.ts'
import { queryText, SearchEngine } from '../src/search.ts'
import type { Video, VectorPair } from '../src/types.ts'

const docs = [
  ['声呐为什么能找到潜艇？', '通过水听器阵列的到达时间差估计声源方位，展示海洋环境中的多径误差。'],
  ['水下摄影实战', '潜水拍珊瑚时，怎样调整白平衡？'],
  ['耳机里的声音为什么有方向？', '双耳录音原理和虚拟环绕声体验。'],
  ['日本自由行的七天', '从东京到京都的铁路和住宿攻略。'],
  ['东京怪谈档案：裂口女', '昭和时期街头被口耳相传的恐怖故事，校园里流传的版本有何不同？'],
  ['北欧神话传说', '从古老叙事诗看雷神的形象演变。'],
  ['断网也能用的 AI 助手', '在自己电脑上用 Ollama 安装并运行开源 LLM，涵盖权重下载与启动对话。'],
  ['大模型正在改变什么？', '对话经济学教授，讨论人工智能对就业的影响。'],
  ['容器部署入门', '在云服务器上启动 Nginx，设置自动续签证书。'],
  ['深度学习入门教程', '神经网络训练、卷积层和反向传播，附可运行的 PyTorch 示例。'],
  ['我的深度学习心得', '如何专注阅读一本书，提高记忆水平，养成高效学习习惯。'],
  ['GPU 内存不够怎么办？', '对比 LLM 的四比特和八比特权重量化，降低推理时的显存占用。'],
  ['显存发热与拆机保养', '更换导热垫和硅脂，降低显卡温度。'],
  ['如何让画面更清晰', '傅里叶变换图像去噪实战。'],
  ['镜头对焦小知识', '自动对焦的几种方式和常用快捷键。'],
  ['河边的鸟类观察日记', '暮色下的湿地有哪些常见鸟类？'],
  ['声卡怎么选择', '录播客、听歌和推耳麦需要哪些设备。'],
  ['普通话正音练习', '分辨声母韵母和声调，认识双唇音。'],
  ['日本大学排名', '留学申请选校指南。'],
  ['游戏新手教程', '破解谜题寻找隐藏宝箱。'],
]
// 计算结果前先标明唯一目标文档，每项取前 3 条对照。
const queries: [string, number][] = [
  ['水下声音定位', 1],
  ['日本都市传说', 5],
  ['本地部署大模型', 7],
  ['深度学习', 10],
  ['怎样减少运行大型语言模型时需要的显存', 12],
]
const videos: Video[] = docs.map(([title, intro], i) => ({
  bvid: String(i + 1),
  title,
  intro,
  cover: '',
  author: '',
  duration: 0,
  folders: ['1'],
  status: 'active',
  updatedAt: 1,
  favTime: 1,
}))
const tcp = createServer()
tcp.listen(0, '127.0.0.1')
await once(tcp, 'listening')
const port = (tcp.address() as { port: number }).port
tcp.close()
await once(tcp, 'close')
const profile = {
  url: 'http://127.0.0.1:' + port + '/v1',
  key: randomUUID(),
  name: 'loopback',
  model: 'embed',
  batch: 8,
  concurrency: 1,
  rpm: 60,
}
const exe = process.env.LLAMA_SERVER
const model = process.env.EMBED_MODEL
if (!exe || !model) throw new Error('请设置 LLAMA_SERVER 和 EMBED_MODEL 两个环境变量')
const server = spawn(
  exe,
  [
    '--embedding',
    '--offline',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--no-webui',
    '-m',
    model,
    '--alias',
    'embed',
    '--no-warmup',
    '-ngl',
    '0',
    '--no-op-offload',
    '-t',
    '4',
    '-np',
    '1',
    '-c',
    '2048',
    '-b',
    '2048',
    '-ub',
    '2048',
    '--api-key',
    profile.key,
  ],
  { windowsHide: true }
)
let logs = ''
server.stderr.on('data', (chunk) => {
  logs += chunk.toString()
})
server.stdout.on('data', (chunk) => {
  logs += chunk.toString()
})
try {
  let ready = false
  for (let i = 0; i < 90 && server.exitCode === null; i++) {
    await wait(250)
    try {
      const check = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(500) })
      if (check.ok) {
        ready = true
        break
      }
    } catch {}
  }
  if (!ready) throw new Error('模型服务启动失败')
  const texts = [...videos.flatMap(inputs), ...queries.map(([text]) => queryText(text))]
  const vecs: Float32Array[] = []
  const started = performance.now()
  for (let i = 0; i < texts.length; i += profile.batch)
    vecs.push(...(await embed(profile, texts.slice(i, i + profile.batch))))
  const elapsed = performance.now() - started
  const pairs = new Map<string, VectorPair>()
  videos.forEach((v, i) =>
    pairs.set(v.bvid, { title: vecs[i * 2], combined: vecs[i * 2 + 1], titleHash: 't', combinedHash: 'c' })
  )
  const engine = new SearchEngine(videos)
  const rows = queries.map(([text, expected], i) => {
    const result: Record<string, unknown> = { text, expected, target: docs[expected - 1][0] }
    for (const mode of ['keyword', 'semantic', 'mixed'] as const) {
      const { hits } = engine.search(
        { mode, text, looseness: 50, folders: [], status: 'active', offset: 0, limit: 30, debug: true },
        vecs[40 + i],
        pairs
      )
      result[mode] = {
        rank: hits.findIndex((h) => Number(h.video.bvid) === expected) + 1 || null,
        top: hits.slice(0, 3).map((h) => h.video.title),
      }
    }
    return result
  })
  const report = { model: basename(model), dim: vecs[0].length, count: texts.length, elapsed, rows }

  console.log(JSON.stringify(report, null, 2))
} catch (e) {
  console.error(e.message, logs.replaceAll(profile.key, '[local]').slice(-2700))
  process.exitCode = 1
} finally {
  if (server.exitCode === null) {
    server.kill()
    await once(server, 'exit')
  }
}
