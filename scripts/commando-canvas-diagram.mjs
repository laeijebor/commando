// Render with the author's installed pr-diagram skill. The viewer only needs
// an ordinary, labelled HTML frame, including for saved copies and downloads.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

function render(input) {
  const source = resolve(input)
  const id = basename(source).replace(/\.json$/i, '')
  if (!/\.json$/i.test(source) || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw Error('Use <frame-id>.json with a valid Canvas id')
  const renderer = process.env.COMMANDO_PR_DIAGRAM_BIN || [
    process.env.CLAUDE_CONFIG_DIR,
    ...['.codex', '.claude', '.claudep', '.agents', '.cursor'].map(root => join(homedir(), root)),
  ].filter(Boolean).map(root => join(root, 'skills/pr-diagram/bin/pr-diagram.mjs')).find(file => existsSync(file))
  if (!renderer) throw Error('Install laeijebor/pr-diagram or set COMMANDO_PR_DIAGRAM_BIN to its bin/pr-diagram.mjs')

  const src = id + '.diagram.html'
  const file = join(dirname(source), src)
  const temp = file + '.' + randomUUID() + '.tmp'
  const out = mkdtempSync(join(tmpdir(), 'canvas-diagram-'))
  try {
    // Keep the original input path so screen-flow images resolve beside the JSON.
    execFileSync(process.execPath, [renderer, 'render', source, '--out', out], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 30000 })
    const svg = readFileSync(join(out, id + '.svg'))
    const size = /<svg\b[^>]*\bviewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg.toString('utf8', 0, 1024))
    if (!size || !(+size[1] > 0 && +size[2] > 0)) throw Error('Missing diagram dimensions')
    const { title } = JSON.parse(readFileSync(source, 'utf8'))
    const label = title.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    // Use image context, never executable SVG markup, even inside the sandbox.
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${label}</title>
<style>body{margin:0}img{display:block;width:100vw;height:100vh;object-fit:contain}</style></head>
<body><img data-canvas-label="${label}" data-canvas-id="${id}" alt="${label}" src="data:image/svg+xml;base64,${svg.toString('base64')}"></body></html>`
    if (Buffer.byteLength(html) > 5 * 1024 * 1024) throw Error('Diagram exceeds the 5 MiB Canvas history limit. Compress or split its screenshots.')
    writeFileSync(temp, html, { flag: 'wx' })
    renameSync(temp, file)
    console.log(JSON.stringify({ id, title, src, x: 0, y: 0, w: Math.ceil(+size[1]), h: Math.ceil(+size[2]), interactive: false }))
  } finally {
    rmSync(temp, { force: true })
    rmSync(out, { recursive: true, force: true })
  }
}

try {
  if (process.argv.length !== 3) throw Error('usage: commando-canvas diagram <frame-id>.json')
  render(process.argv[2])
} catch (error) {
  console.error('commando-canvas diagram:', error.message)
  process.exitCode = 1
}
