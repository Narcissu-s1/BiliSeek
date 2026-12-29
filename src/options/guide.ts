import { parseQuery } from '../search.ts'
import { click, input, set } from './ui.ts'

const practice = input('guide-text')
const examples = document.querySelectorAll<HTMLButtonElement>('#guide [data-query]')
function explainQuery() {
  const text = practice.value.trim()
  const { terms, must, exclude } = parseQuery(text)
  set('guide-positive', terms.join('、') || (exclude.length ? '仅排除指定词' : '—'))
  set('guide-must', must.join('、') || '无')
  set('guide-exclude', exclude.join('、') || '无')
  for (const button of examples) button.setAttribute('aria-pressed', String(button.textContent?.trim() === text))
  input('guide-copy').disabled = !terms.length && !exclude.length
  set('guide-note', '')
}
for (const button of examples) {
  button.onclick = () => {
    practice.value = button.textContent!.trim()
    explainQuery()
  }
}
practice.oninput = explainQuery
practice.value = examples[0].textContent!.trim()
explainQuery()
click('guide-copy', async () => {
  try {
    await navigator.clipboard.writeText(practice.value.trim())
    set('guide-note', '已复制。去收藏页打开「增强搜索」，粘贴后按回车。')
  } catch {
    practice.select()
    set('guide-note', '搜索词已选中，请按 Ctrl + C 复制。')
  }
})
