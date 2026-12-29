import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanIntro, queryText, SearchEngine } from '../src/search.ts'
import type { Video, SearchRequest, VectorPair } from '../src/types.ts'

function video(bvid: string, title: string, intro = '', more: Partial<Video> = {}): Video {
  return {
    bvid,
    title,
    intro,
    folders: ['A'],
    status: 'active',
    author: '李老师',
    cover: '',
    duration: 100,
    updatedAt: 100,
    favTime: 100,
    ...more,
  }
}

function req(text: string, more: Partial<SearchRequest> = {}): SearchRequest {
  return {
    text,
    mode: 'keyword',
    status: 'active',
    folders: [],
    looseness: 50,
    offset: 0,
    limit: 30,
    debug: false,
    ...more,
  }
}

// 用可控的单位向量检查召回与排序，避免依赖模型或网络。
const query = Float32Array.of(1, 0)
function pair(title: number, combined = title): VectorPair {
  const unit = (x: number) => Float32Array.of(x, Math.sqrt(1 - x * x))
  return { title: unit(title), combined: unit(combined), titleHash: '', combinedHash: '' }
}

test('清洗只删模板、重复段和链接，保留专业名词、型号及正常的一键三连话题', () => {
  const intro =
    'C++ 与 GPT-4.1\n喜欢记得一键三连！\n商务合作请联系 test@example.org\n' +
    'C++ 与 GPT-4.1\nhttps://example.org/path\n为什么一键三连有效？'
  assert.equal(cleanIntro(intro), 'C++ 与 GPT-4.1\n为什么一键三连有效？')
  assert.equal(cleanIntro('  https://b23.tv/x\n\n商务合作：xxx\n'), '')
})

test('按正向词构建向量输入，保留连字符，排除纯负向查询', () => {
  assert.equal(queryText('GPT-4  “机器 学习” -ChatGPT -"强化 学习"'), 'GPT-4 机器 学习')
  assert.equal(queryText('-广告 -攻略'), '')
})

test('关键词不使用作者、BV 号、文件夹名，按范围去重，失效及回收站隔离', () => {
  const engine = new SearchEngine([
    video('BV1001', '海岸', '声呐', { folders: ['风景'] }),
    video('BV1001', '海岸', '声呐', { folders: ['B'] }),
    video('BV1002', '海岸', '', { status: 'invalid' }),
    video('BV1003', '海岸', '', { status: 'trash', folders: [] }),
  ])
  for (const text of ['李老师', 'BV1001', '风景']) assert.equal(engine.search(req(text)).total, 0)
  for (const folders of [[], ['B'], ['风景'], ['风景', 'B']]) {
    const result = engine.search(req('声呐', { folders }))
    assert.equal(result.total, 1)
    assert.deepEqual(result.hits[0].highlights, [])
    assert.equal(result.hits[0].scores, undefined)
  }
  assert.equal(engine.search(req('海岸', { folders: ['A'] })).total, 0)
  assert.equal(engine.search(req('', { status: 'invalid' })).hits[0].video.bvid, 'BV1002')
  assert.equal(engine.search(req('', { status: 'trash' })).hits[0].video.bvid, 'BV1003')
})

test('三种模式都执行引号与减号，跨字段不构成短语，纯排除在本地过滤', () => {
  const docs = [
    video('1', '人工智能', '聊大模型'),
    video('2', '大模型', 'ChatGPT'),
    video('3', '大模', '型'),
    video('4', '人工智能', '神经网络'),
  ]
  const engine = new SearchEngine(docs)
  const vectors = new Map(docs.map((doc) => [doc.bvid, pair(0.99)]))
  for (const mode of ['keyword', 'mixed', 'semantic'] as const) {
    const result = engine.search(req('人工智能 "大模型" -ChatGPT', { mode, looseness: 100 }), query, vectors)
    assert.deepEqual(
      result.hits.map((hit) => hit.video.bvid),
      ['1']
    )
    assert.equal(engine.search(req('-ChatGPT', { mode }), query, vectors).total, 3)
  }
})

test('连续字符串与中文分词并存，多词部分匹配保留，排除穿透的零命中', () => {
  const engine = new SearchEngine([
    video('1', '爬虫'),
    video('2', 'Python 爬虫 教程'),
    video('3', '机器学习的入门教程'),
    video('4', '机器学习入门'),
    video('5', '神经网络'),
  ])
  const hits = engine.search(req('Python 爬虫 教程')).hits
  assert.equal(hits[0].video.bvid, '2')
  assert.ok(hits.some((hit) => hit.video.bvid === '1'))
  assert.ok(!hits.some((hit) => hit.video.bvid === '5'))
  assert.equal(engine.search(req('机器学习入门')).total, 2)
  assert.equal(engine.search(req('"机器学习入门"')).total, 1)
})

test('全半角、空白、NFKC 展开字形和代理对的高亮位置指向原文', () => {
  const title = '🎹 ＧＰＴ ４、gpt4、㍿'
  const engine = new SearchEngine([video('1', title)])
  const result = engine.search(req('GPT4 株式会社')).hits[0]
  assert.deepEqual(
    result.highlights.map(([a, b]) => title.slice(a, b)),
    ['ＧＰＴ ４', 'gpt4', '㍿']
  )
})

test('双向量综合评分保留单路强命中，弱相关允许无结果，未建库视频仍可用关键词', () => {
  const engine = new SearchEngine([video('1', '声呐'), video('2', '水听器'), video('3', '水下声音定位')])
  const vectors = new Map([
    ['1', pair(-0.8, 0.98)],
    ['2', pair(0.9, 0.01)],
  ])
  const request = req('水下声音定位', { mode: 'semantic', debug: true })
  const semantic = engine.search(request, query, vectors)
  assert.deepEqual(
    semantic.hits.map((hit) => hit.video.bvid),
    ['2', '1']
  )
  assert.deepEqual(semantic.hits[0].highlights, [])
  assert.equal(semantic.hits[0].scores?.['语义排名'], 1)
  assert.equal(semantic.hits[0].scores?.['最终排名'], 1)
  assert.equal(engine.search(request, query, new Map([['1', pair(0.05)]])).total, 0)
  assert.equal(engine.search(request).hits[0].video.bvid, '3')
  assert.equal(engine.search({ ...request, mode: 'mixed' }, query, vectors).total, 3)
})

test('混合检索允许双路可靠结果超过仅字面命中，分数不展示为概率', () => {
  const engine = new SearchEngine([video('1', '深度学习心得'), video('2', '学习神经网络')])
  const vectors = new Map([
    ['1', pair(0.01)],
    ['2', pair(0.98)],
  ])
  const result = engine.search(req('深度 学习', { mode: 'mixed', debug: true }), query, vectors)
  assert.deepEqual(
    result.hits.map((hit) => hit.video.bvid),
    ['2', '1']
  )
  assert.equal(result.hits[1].scores?.['精确命中'], 1)
})

test('宽松度只扩大候选范围，稳定翻页，调试导出保留全局名次', () => {
  const docs = Array.from({ length: 100 }, (_, i) => video(String(i), '视频 ' + i))
  const vectors = new Map(docs.map((doc, i) => [doc.bvid, pair(1 - i / 100)]))
  const engine = new SearchEngine(docs)
  const request = req('主题', { mode: 'semantic', debug: true, limit: 100 })
  let previous: string[] = []
  for (let looseness = 0; looseness <= 100; looseness += 10) {
    const result = engine.search({ ...request, looseness }, query, vectors)
    const current = result.hits.map((hit) => hit.video.bvid)
    assert.ok(previous.every((id) => current.includes(id)))
    previous = current
  }
  assert.ok(previous.length > 60)
  const secondPage = engine.search({ ...request, looseness: 100, offset: 30, limit: 30 }, query, vectors)
  assert.equal(secondPage.hits.length, 30)
  assert.equal(secondPage.hits[0].scores?.['最终排名'], 31)
  assert.deepEqual(
    secondPage.hits.map((hit) => hit.video.bvid),
    previous.slice(30, 60)
  )
})

test('标题命中优先于简介正文和话题标签，单个与连续标签仍参与必含和排除', () => {
  const engine = new SearchEngine([
    video('tags', '街机游戏', '#社会#日本历史##赌博'),
    video('tag', '旅行记录', '#日本历史#'),
    video('body', '纪录片', '讲解日本历史。'),
    video('title', '日本历史入门'),
    video('other', '日本风景'),
  ])
  const ids = (text: string) => engine.search(req(text)).hits.map((hit) => hit.video.bvid)
  const matches = ids('"日本" "历史"')
  assert.deepEqual(matches.slice(0, 2), ['title', 'body'])
  assert.deepEqual(matches.slice(2).sort(), ['tag', 'tags'])
  assert.deepEqual(ids('"日本历史" -赌博'), ['title', 'body', 'tag'])
  assert.deepEqual(ids('-"日本历史"'), ['other'])
})

test('双向量以较高分的 75% 和较低分的 25% 排序，两个字段都相关的结果可领先', () => {
  const engine = new SearchEngine([video('A', '甲'), video('B', '乙'), video('C', '丙')])
  const vectors = new Map([
    ['A', pair(0.86, 0.83)],
    ['B', pair(0.87, 0.42)],
    ['C', pair(0.65, 0.85)],
  ])
  const { hits } = engine.search(req('日本历史', { mode: 'semantic', debug: true }), query, vectors)
  assert.deepEqual(
    hits.map((hit) => hit.video.bvid),
    ['A', 'C', 'B']
  )
  assert.deepEqual(
    hits.map((hit) => Number(hit.scores?.['语义得分']).toFixed(4)),
    ['0.8525', '0.8000', '0.7575']
  )
})

test('混合检索保留同一语义名次下的实际分差', () => {
  const engine = new SearchEngine([video('1', '日本历史'), video('2', '战国'), video('3', '幕府')])
  const secondScore = (similarity: number) => {
    const vectors = new Map([
      ['1', pair(0.91)],
      ['2', pair(similarity)],
      ['3', pair(0.4)],
    ])
    const { hits } = engine.search(req('日本历史', { mode: 'mixed', debug: true }), query, vectors)
    const scores = hits.find((hit) => hit.video.bvid === '2')?.scores
    assert.equal(scores?.['语义排名'], 2)
    return Number(scores?.['综合得分'])
  }
  assert.ok(secondScore(0.9) > secondScore(0.51))
})

test('混合检索对型号查询分配更高的关键词权重', () => {
  const model = 'RTX 5090'
  const description = '为什么显卡在运行大型游戏时会突然掉帧'
  const engine = new SearchEngine([video('1', model, description), video('2', '其他内容')])
  const vectors = new Map([
    ['1', pair(0.9)],
    ['2', pair(0.4)],
  ])
  const weight = (text: string) => {
    const { hits } = engine.search(req(text, { mode: 'mixed', debug: true }), query, vectors)
    const value = hits[0].scores?.['语义权重']
    assert.ok(typeof value === 'number' && value >= 0 && value <= 1)
    return value
  }
  assert.ok(weight(model) < weight(description))
})

test('零散分词排在关键词第一时，仍按实际覆盖率折减关键词权重', () => {
  const engine = new SearchEngine([video('1', '东京怪谈档案'), video('2', '北欧神话传说')])
  const vectors = new Map([
    ['1', pair(0.9)],
    ['2', pair(0.75)],
  ])
  const { hits } = engine.search(req('日本都市传说', { mode: 'mixed', debug: true }), query, vectors)
  assert.deepEqual(
    hits.map((hit) => hit.video.bvid),
    ['1', '2']
  )
  const scores = hits[1].scores!
  assert.equal(scores.关键词排名, 1)
  assert.ok(Number(scores.关键词权重) < 0.2)
})

test('混合模式并列分数共用名次，只有一路入选时该路权重为一', () => {
  const engine = new SearchEngine([video('1', '日本历史'), video('2', '日本历史', '', { favTime: 200 })])
  const vectors = new Map([
    ['1', pair(0.4)],
    ['2', pair(0.4)],
  ])
  const run = (text: string, looseness: number) =>
    engine.search(req(text, { mode: 'mixed', debug: true, looseness }), query, vectors).hits
  const hits = run('日本历史', 50)
  assert.deepEqual(
    hits.map((hit) => hit.video.bvid),
    ['2', '1']
  )
  assert.ok(hits.every((hit) => hit.scores?.关键词排名 === 1 && hit.scores?.语义排名 === 1))
  assert.equal(run('日本历史', 0)[0].scores?.关键词权重, 1)
  assert.equal(run('幕府', 50)[0].scores?.语义权重, 1)
})
