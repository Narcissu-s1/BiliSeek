import { build } from 'esbuild'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'

const dir = 'extension'
await mkdir(dir, { recursive: true })
const tokens = await readFile('src/tokens.css', 'utf8')
const dialog = await readFile('src/dialog.css', 'utf8')
const bundle = await build({
  entryPoints: ['background', 'content', 'options', 'offscreen'].map((x) => 'src/' + x + '.ts'),
  outdir: dir,
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  legalComments: 'eof',
  metafile: true,
  plugins: [{
    name: 'panel-css',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]panel\.css$/ }, async ({ path }) => ({
        contents: [tokens, await readFile(path, 'utf8'), dialog].join('\n'),
        loader: 'text',
      }))
    },
  }],
})
const optionsInputs = Object.keys(bundle.metafile.outputs[dir + '/options.js'].inputs)
if (optionsInputs.some(path => path.includes('fflate/') || path.endsWith('/backup-format.ts')))
  throw new Error('设置页不应加载 ZIP 打包代码')
for (const f of ['manifest.json', 'src/options.html']) {
  await copyFile(f, dir + '/' + f.split('/').pop())
}
for (const file of ['content.css', 'options.css']) {
  const css = await readFile('src/' + file, 'utf8')
  const parts = file === 'options.css' ? [tokens, css, dialog] : [tokens, css]
  await writeFile(dir + '/' + file, parts.join('\n'))
}
await writeFile(
  dir + '/offscreen.html',
  '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>BiliSeek 备份</title><script src="offscreen.js"></script></html>'
)
await copyFile('LICENSE', dir + '/LICENSE.txt')
await copyFile('node_modules/fflate/LICENSE', dir + '/fflate-LICENSE.txt')

// 随源码保留图标母版和各尺寸的 PNG，构建时不需要图形渲染环境。
for (const size of [16, 32, 48, 128]) {
  const name = 'icon' + size + '.png'
  await copyFile('src/' + name, dir + '/' + name)
}
