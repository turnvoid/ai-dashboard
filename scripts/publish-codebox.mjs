#!/usr/bin/env node
/**
 * publish:codebox —— 把整个 Web 项目（client 静态 + server Node 服务，含完整复刻能力）
 * 发布到一个 AiLab CodeBox 容器，容器内起长驻 Node 服务对外提供 Web 站点。
 *
 * 与现有「大屏单文件发布器」（server/src/ailab/publish.ts）的区别：
 * - 那个发单个大屏 HTML + python http.server 静态服务
 * - 本脚本发整个项目：编译产物 + 依赖 + 浏览器，容器内起 node server 进程
 *
 * 幂等设计（核心）：复用同一个 CodeBox 容器，首次发布装依赖 + 浏览器，
 * 后续发布探测到已装就跳过，只传新代码 + 重启服务，秒级完成。
 *
 * 用法：
 *   npm run publish:codebox                      # 交互选一套 ak/sk
 *   npm run publish:codebox -- --profile 1       # 按索引/名称选（account-1 或 1）
 *   npm run publish:codebox -- --no-build        # 跳过宿主构建（已构建过）
 *   npm run publish:codebox -- --no-deps         # 跳过容器内装依赖（复刻功能降级）
 *
 * 凭据文件：<repoRoot>/.codebox-aksk.json（已 gitignore，数组：[{name,endpoint,accessKey,secretKey}]）
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import {
  CodeboxError,
  ensureCodebox,
  fireAndForgetSsh,
  projectSlug,
  publishPort,
  runSsh,
  uploadFile,
} from './lib/codebox-cli.mjs'

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')
const AKSK_FILE = join(REPO_ROOT, '.codebox-aksk.json')

/** 容器内工作目录布局（满足 server 的 cwd=/workspace/server 与同级 client 假设） */
const REMOTE_ROOT = '/workspace'
const REMOTE_SERVER = `${REMOTE_ROOT}/server`
const REMOTE_CLIENT = `${REMOTE_ROOT}/client`
/** server 监听此端口（= create 预置的 debug 端口，publish 能暴露它） */
const SERVE_PORT = 9229

const STEPS = 8
let _step = 0

/* ------------------------------ 小工具 ------------------------------ */

function step(label) {
  console.log(`\n[${++_step}/${STEPS}] ${label}`)
}
function pass(msg) {
  console.log(`  ✅ ${msg}`)
}
function warn(msg) {
  console.log(`  ⚠️  ${msg}`)
}
function die(msg) {
  console.error(`\n❌ ${msg}`)
  process.exit(1)
}

/** 解析命令行参数 */
function parseArgs(argv) {
  const args = { profile: null, noBuild: false, noDeps: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--profile' || a === '-p') args.profile = argv[++i]
    else if (a === '--no-build') args.noBuild = true
    else if (a === '--no-deps') args.noDeps = true
  }
  return args
}

/** 读 .codebox-aksk.json；按 --profile 选一套，无则交互选 */
async function chooseProfile(argProfile) {
  if (!existsSync(AKSK_FILE)) {
    die(`凭据文件不存在：${AKSK_FILE}\n请先创建（格式见 docs/PUBLISH_CODEBOX.md）`)
  }
  let list
  try {
    list = JSON.parse(readFileSync(AKSK_FILE, 'utf8'))
  } catch (e) {
    die(`凭据文件解析失败：${e.message}`)
  }
  if (!Array.isArray(list) || list.length === 0) {
    die('凭据文件为空或格式不对（应为对象数组）')
  }
  list.forEach((c, i) => {
    if (!c.endpoint || !c.accessKey || !c.secretKey) {
      die(`凭据第 ${i + 1} 条字段不全（需 endpoint/accessKey/secretKey）`)
    }
  })

  // 有 --profile：按 name 精确匹配，否则按索引（1-based）
  if (argProfile) {
    const byName = list.find((c) => c.name === argProfile)
    if (byName) return { ...byName, _name: byName.name }
    const idx = Number(argProfile)
    if (Number.isInteger(idx) && idx >= 1 && idx <= list.length) {
      return { ...list[idx - 1], _name: list[idx - 1].name || `account-${idx}` }
    }
    die(`--profile "${argProfile}" 没匹配到（可用：${list.map((c, i) => c.name || `#${i + 1}`).join(' / ')}）`)
  }

  // 无 --profile：交互选
  console.log('可用凭据：')
  list.forEach((c, i) =>
    console.log(`  ${i + 1}. ${c.name || '(未命名)'}  endpoint=${c.endpoint}  ak=${c.accessKey.slice(0, 8)}...`)
  )
  const rl = readline.createInterface({ input, output })
  let answer
  try {
    answer = await rl.question(`选一套（输入序号 1-${list.length}，默认 1）：`)
  } finally {
    rl.close()
  }
  const idx = Number(answer?.trim()) || 1
  if (idx < 1 || idx > list.length) die(`序号超出范围：${idx}`)
  return { ...list[idx - 1], _name: list[idx - 1].name || `account-${idx}` }
}

/** 在宿主跑构建（client 渲染层 + server）。注入 VITE_API_BASE=/ 让前端走同源 http 模式。 */
function buildOnHost() {
  const tasks = [
    { cwd: join(REPO_ROOT, 'server'), cmd: 'npm', args: ['run', 'build'], label: 'server 编译', env: {} },
    {
      cwd: join(REPO_ROOT, 'client'),
      cmd: 'npm',
      args: ['run', 'build:renderer'],
      label: 'client 构建产物',
      env: { VITE_API_BASE: '/' },
    },
  ]
  for (const t of tasks) {
    process.stdout.write(`  ▶ ${t.label}...`)
    // Windows 上 npm 是 .cmd 批处理，spawn 不加 shell 会找不到；跨平台一律 shell:true
    const r = spawnSync(t.cmd, t.args, { cwd: t.cwd, encoding: 'utf8', env: { ...process.env, ...t.env }, shell: true })
    if (r.status !== 0) {
      console.log(' 失败')
      die(`${t.label}失败（退出码 ${r.status}）：\n${r.stderr || r.stdout}`)
    }
    console.log(' 完成')
  }
}

/**
 * 在宿主打包要上传的文件树成一个 tar.gz。
 * 容器布局：/workspace/{server,client,loop-engine}，server cwd=/workspace/server。
 *
 * 打包内容：
 * - server/dist + server/package.json（装依赖用）
 * - client/dist + client/templates + client/public/covers
 * - loop-engine/package.json（file: 依赖引用占位；实际源码已编进 server/dist）
 */
function makePackage() {
  const tmp = join(REPO_ROOT, '.publish-tmp')
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(join(tmp, 'server'), { recursive: true })
  mkdirSync(join(tmp, 'client'), { recursive: true })

  const serverDist = join(REPO_ROOT, 'server', 'dist')
  if (!existsSync(serverDist)) die(`server 构建产物不存在：${serverDist}\n请去掉 --no-build 先构建`)
  cpSync(serverDist, join(tmp, 'server', 'dist'), { recursive: true })
  cpSync(join(REPO_ROOT, 'server', 'package.json'), join(tmp, 'server', 'package.json'))
  // prompts/：运行时资源（LLM prompt 文件，prompts.ts 按 cwd/prompts 读取，不编译进 dist）
  const serverPrompts = join(REPO_ROOT, 'server', 'prompts')
  if (existsSync(serverPrompts)) cpSync(serverPrompts, join(tmp, 'server', 'prompts'), { recursive: true })
  // bin/ailab-codebox/：codebox CLI 二进制，用于 Web 端「发布大屏」功能。
  // 容器是 Linux，只需带 linux x86_64 二进制（不带 win/mac 的，省 ~39MB）
  const binDir = join(REPO_ROOT, 'server', 'bin', 'ailab-codebox')
  if (existsSync(binDir)) {
    mkdirSync(join(tmp, 'server', 'bin', 'ailab-codebox'), { recursive: true })
    const linuxBin = join(binDir, 'ailab-codebox')
    if (existsSync(linuxBin)) cpSync(linuxBin, join(tmp, 'server', 'bin', 'ailab-codebox', 'ailab-codebox'))
  }

  const loopPkg = join(REPO_ROOT, 'loop-engine', 'package.json')
  if (existsSync(loopPkg)) {
    mkdirSync(join(tmp, 'loop-engine'), { recursive: true })
    cpSync(loopPkg, join(tmp, 'loop-engine', 'package.json'))
  }

  const clientDist = join(REPO_ROOT, 'client', 'dist')
  if (!existsSync(clientDist)) die(`client 构建产物不存在：${clientDist}\n请去掉 --no-build 先构建`)
  cpSync(clientDist, join(tmp, 'client', 'dist'), { recursive: true })
  const clientTpl = join(REPO_ROOT, 'client', 'templates')
  if (existsSync(clientTpl)) cpSync(clientTpl, join(tmp, 'client', 'templates'), { recursive: true })
  // 整个 client/public：covers（封面种子）+ preview（种子大屏的 mock 预览 HTML，boot 时 copyPreview 要读）
  const clientPublic = join(REPO_ROOT, 'client', 'public')
  if (existsSync(clientPublic)) cpSync(clientPublic, join(tmp, 'client', 'public'), { recursive: true })

  // 打成 tar.gz（系统 tar：Git Bash / Linux / macOS 都有）。
  // 关键：Git Bash 下 Windows 绝对路径 D:\... 里的冒号会被 tar 误当成 host:path，
  // 故改用 cwd 切到 tmp 后用相对文件名，彻底避开冒号问题。
  const tarball = join(tmp, 'pkg.tar.gz')
  const r = spawnSync('tar', ['-czf', 'pkg.tar.gz', 'server', 'client', 'loop-engine'], {
    cwd: tmp,
    encoding: 'utf8',
    shell: true,
  })
  if (r.status !== 0) die(`打包失败：${r.stderr || r.stdout}`)
  return tarball
}

/**
 * 容器内探测依赖就绪状态 + 幂等安装。
 * 返回 { depsOk, browserOk }。
 */
async function probeAndInstall(alias, noDeps) {
  const probe = await runSsh(
    alias,
    // ls 加 >/dev/null 静默：只让 echo 输出 1（否则 ls 会打印文件路径污染变量）
    `D=$(ls ${REMOTE_SERVER}/node_modules/express/package.json >/dev/null 2>&1 && echo 1); ` +
      `P=$(ls -d ~/.cache/ms-playwright/chromium-* 2>/dev/null | head -1); ` +
      `echo "DEPS=$D|PW=$P"`,
    { timeout: 20_000, allowNonZero: true }
  )
  const out = probe.stdout.trim()
  const depsOk = out.includes('DEPS=1')
  // PW= 后跟了路径才算装了；空则未装
  const pwMatch = out.match(/PW=(.*)/)
  const browserOk = !!(pwMatch && pwMatch[1].trim())
  console.log(`  探测：运行时依赖${depsOk ? '✓' : '✗'}  playwright浏览器${browserOk ? '✓' : '✗'}`)

  if (depsOk && browserOk) {
    pass('依赖与浏览器均已就绪，跳过安装')
    return { depsOk, browserOk }
  }
  if (noDeps) {
    warn('--no-deps 指定跳过安装；依赖/浏览器缺失将导致 server 启动失败或复刻功能降级')
    return { depsOk, browserOk }
  }

  // 需要装东西前，先根治容器内的 npm 源问题：容器默认 ~/.npmrc 配的是内网源（如
  // npm.uedc.sangfor.com.cn），容器访问不到会让所有 npm/npx 命令无限卡住。
  // 这里统一覆盖为公网源，后续 npm install / npx 全部受益（含 playwright 内部的 npm exec）。
  if (!depsOk || !browserOk) {
    await runSsh(alias, `echo 'registry=https://registry.npmjs.org/' > ~/.npmrc`, { timeout: 10_000, allowNonZero: true })
  }

  // 装运行时依赖：先抠掉 package.json 里 loop-engine 的 file: 引用（容器内无该相对结构）。
  // 输出重定向到日志文件 —— npm install 输出量大，runSsh 通过 stdout 收集会背压卡死，
  // 重定向后 stdout 为空，runSsh 只等命令结束。
  if (!depsOk) {
    warn('首次安装依赖（容器内 npm install，可能需要几分钟）...')
    const sedCmd =
      `cd ${REMOTE_SERVER} && ` +
      `sed -i '/loop-engine/d' package.json && ` +
      `npm install --omit=dev --no-audit --no-fund > /tmp/npm-install.log 2>&1`
    try {
      await runSsh(alias, sedCmd, { timeout: 600_000, allowNonZero: true })
      const chk = await runSsh(
        alias,
        `ls ${REMOTE_SERVER}/node_modules/express/package.json >/dev/null 2>&1 && echo OK || echo FAIL`,
        { timeout: 15_000, allowNonZero: true }
      )
      if (!chk.stdout.includes('OK')) {
        // 装失败：取日志末尾帮定位
        const log = await runSsh(alias, 'tail -10 /tmp/npm-install.log 2>/dev/null', { timeout: 10_000, allowNonZero: true })
        throw new Error(`express 装完后仍找不到：${log.stdout.trim() || '无日志'}`)
      }
      pass('运行时依赖安装完成')
    } catch (e) {
      die(`容器内装依赖失败：${e.message}\n建议检查容器网络/npm 源，或用 --no-deps 跳过（server 可能无法启动）`)
    }
  }

  // 装浏览器（独立，失败不阻塞；输出同样重定向到文件避免背压）。
  // 关键：用国内镜像 PLAYWRIGHT_DOWNLOAD_HOST（官方 cdn.playwright.dev 国内访问极慢/不稳，
  // 实测官方源下载数分钟仅 10%；换 npmmirror 镜像后稳定快速）。
  if (!browserOk) {
    warn('安装 playwright chromium 浏览器（约 180MB，用国内镜像，首次约 1-2 分钟）...')
    try {
      await runSsh(
        alias,
        `cd ${REMOTE_SERVER} && PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright npx playwright install chromium > /tmp/pw-install.log 2>&1`,
        { timeout: 600_000, allowNonZero: true }
      )
      // 验证 chrome 可执行文件真的在
      const chk = await runSsh(
        alias,
        `find ~/.cache/ms-playwright -name chrome -type f 2>/dev/null | head -1`,
        { timeout: 15_000, allowNonZero: true }
      )
      if (chk.stdout.trim()) {
        pass('浏览器安装完成')
        return { depsOk: true, browserOk: true }
      }
      const log = await runSsh(alias, 'tail -8 /tmp/pw-install.log 2>/dev/null', { timeout: 10_000, allowNonZero: true })
      throw new Error(`chromium 装完后找不到可执行文件：${log.stdout.trim() || '无日志'}`)
    } catch (e) {
      warn(`浏览器安装失败：${e.message}\n复刻（参考图截图）功能将降级，server 仍可启动`)
      return { depsOk: true, browserOk: false }
    }
  }
  return { depsOk: true, browserOk }
}

/**
 * 起容器内 server：先杀旧进程，setsid 起后台服务，单独 curl /healthz 验证。
 * 环境变量：PORT=9229（复用预置 debug 端口）、WEB_CLIENT_DIR 指向前端产物（同源托管）。
 */
async function startServer(alias) {
  // 清理旧 server 进程（字符串拼接绕过 pgrep -f 自身匹配，避免误杀 bash 会话）
  await runSsh(
    alias,
    `PIDS=$(pgrep -f "dist/server/src/index.js"); [ -n "$PIDS" ] && kill $PIDS 2>/dev/null; true`,
    { timeout: 20_000, allowNonZero: true }
  )

  // 起后台服务（fire-and-forget：远程 setsid 独立存活，ssh 可能不 close，固定等几秒后 kill）
  await fireAndForgetSsh(
    alias,
    `cd ${REMOTE_SERVER} && PORT=${SERVE_PORT} WEB_CLIENT_DIR=${REMOTE_CLIENT}/dist ` +
      `setsid node dist/server/src/index.js </dev/null >/tmp/server.log 2>&1 & exit 0`,
    4000
  )

  // 等服务就绪后 curl 探活（server 有 /healthz 路由）
  await new Promise((r) => setTimeout(r, 3500))
  const probe = await runSsh(alias, `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:${SERVE_PORT}/healthz`, {
    timeout: 20_000,
    allowNonZero: true,
  })
  const code = probe.stdout.trim()
  if (code !== '200') {
    const log = await runSsh(alias, 'tail -15 /tmp/server.log 2>/dev/null', { timeout: 10_000, allowNonZero: true })
    die(`server 没起来（容器内 ${SERVE_PORT} 返回 ${code || '空'}）：\n${log.stdout.trim() || '无日志'}`)
  }
  pass(`server 已在容器内 ${SERVE_PORT} 端口运行`)
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const args = parseArgs(process.argv.slice(2))

  console.log('============ publish:codebox — 发布 Web 项目到 CodeBox ============')

  /* ① 选凭据 */
  step('选择凭据')
  const cred = await chooseProfile(args.profile)
  pass(`已选：${cred._name || cred.name}（endpoint=${cred.endpoint}）`)

  /* ② 宿主构建 */
  step('宿主构建')
  if (args.noBuild) {
    warn('--no-build 跳过构建（请确认 dist 已存在）')
  } else {
    buildOnHost()
    pass('client + server 构建完成')
  }

  /* ③ 容器生命周期：init / list / create / open */
  step('准备 CodeBox 容器')
  // CodeBox name：默认用项目名（ai-dashboard），可用 CODEBOX_NAME 环境变量覆盖。
  // 多账号部署同一项目时，不同账号的容器若用同名，会因 ~/.ssh/config 的 alias 撞车
  // （"ssh alias X is already managed for uuid Y"）。故多账号场景需用 CODEBOX_NAME 区分。
  const codeName = process.env.CODEBOX_NAME
    ? projectSlug(process.env.CODEBOX_NAME)
    : projectSlug(REPO_ROOT.split(/[\\/]/).pop() || 'ai-dashboard')
  let alias
  let created = false
  try {
    const r = await ensureCodebox(cred, codeName)
    alias = r.alias
    created = r.created
  } catch (e) {
    if (e instanceof CodeboxError) die(e.message)
    throw e
  }
  pass(`CodeBox「${codeName}」就绪（${created ? '本次新建' : '复用已有'}，ssh alias=${alias}）`)

  /* ④ 打包上传 */
  step('打包并上传项目')
  const tarball = makePackage()
  const sizeMb = statSync(tarball).size / 1024 / 1024
  // 上传二进制 tar：用 uploadFile（spawnSync 的 inputFile 流式喂 stdin），
  // 不用 runSsh 的 stdin 管道（对 MB 级二进制不可靠，会卡死）
  uploadFile(alias, tarball, '/tmp/pkg.tar.gz', { timeout: 120_000 })
  await runSsh(alias, `mkdir -p ${REMOTE_SERVER} ${REMOTE_CLIENT} && tar xzf /tmp/pkg.tar.gz -C ${REMOTE_ROOT} && rm -f /tmp/pkg.tar.gz`, {
    timeout: 120_000,
    allowNonZero: true,
  })
  pass(`项目已上传并解包到 ${REMOTE_ROOT}（约 ${sizeMb.toFixed(1)} MB）`)
  rmSync(join(REPO_ROOT, '.publish-tmp'), { recursive: true, force: true })

  /* ⑤ 幂等装依赖 + 浏览器 */
  step('依赖就绪探测 + 幂等安装')
  const env = await probeAndInstall(alias, args.noDeps)
  if (env.depsOk && env.browserOk) pass('环境完整：含复刻能力')
  else if (env.depsOk) warn('运行时依赖已就绪，但浏览器缺失 → 复刻功能降级')
  else warn('依赖缺失（可能用 --no-deps 跳过），server 启动可能失败')

  /* ⑥ 起 server */
  step('启动 server 服务')
  await startServer(alias)

  /* ⑦ publish 暴露公网 */
  step('发布到公网')
  let pub
  try {
    pub = publishPort(codeName, SERVE_PORT)
  } catch (e) {
    if (e instanceof CodeboxError) die(e.message)
    throw e
  }
  const publicUrl = typeof pub.public_url === 'string' ? pub.public_url : ''
  if (!publicUrl) die('发布完成，但 AiLab 没有返回公网地址')
  pass(`公网地址：${publicUrl}`)

  /* ⑧ 完成 */
  console.log('\n============ 发布完成 ============')
  console.log(`🌐 访问地址：${publicUrl}`)
  console.log(`📦 CodeBox：${codeName}（${created ? '新建' : '复用'}）`)
  console.log(`🔌 端口：容器内 ${SERVE_PORT} → 公网 ${pub.public_address || '?'}`)
  if (!env.browserOk) console.log(`ℹ️  复刻（参考图）功能因浏览器未装而降级，其余功能正常`)
  console.log(`\n下次发布同容器会跳过装依赖，只传新代码 + 重启服务，更快。`)
}

main().catch((e) => {
  if (e instanceof CodeboxError) die(e.message)
  console.error(e)
  process.exit(1)
})
