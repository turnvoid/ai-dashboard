// 极简静态服务器：以 echarts 包根为 web 根，不依赖任何包，仅供 demo 本地验证用
// 访问 http://localhost:8848/demo/  即可看到 demo（其 index.html 引用 ../echarts.min.js）
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = normalize(fileURLToPath(new URL('..', import.meta.url))) // server/vendor/echarts/
const PORT = 8848
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml'
}

const server = http.createServer(async (req, res) => {
  try {
    let p = decodeURIComponent((req.url.split('?')[0]))
    if (p === '/' || p === '/demo') { res.writeHead(302, { Location: '/demo/' }); res.end(); return }
    if (p === '/demo/') p = '/demo/index.html'
    const full = normalize(join(ROOT, p))
    if (!full.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return }
    const body = await readFile(full)
    res.writeHead(200, { 'Content-Type': MIME[extname(full)] || 'application/octet-stream' })
    res.end(body)
  } catch (e) {
    res.writeHead(404); res.end('not found: ' + req.url + '\n' + e.message)
  }
})

server.listen(PORT, () => {
  console.log(`ECharts demo 静态服务`)
  console.log(`  demo:  http://localhost:${PORT}/demo/`)
  console.log(`  根目录: ${ROOT}`)
})
