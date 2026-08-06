/**
 * CodeBox CLI 共享封装 —— ailab-codebox 命令行工具 + 系统 ssh 的执行器。
 *
 * 与 server/src/ailab/publish.ts 的底层封装同构（runCli / runSsh / fireAndForgetSsh /
 * cliPath / readCfgField / sshAvailable），这里用 ESM 重写供 scripts/ 下的发布脚本复用，
 * 不改动 server 端正在跑的发布器（避免影响线上大屏发布链路）。
 *
 * 约定：server 总从 server/ 目录运行，故 BIN_DIR = cwd()/bin/ailab-codebox。
 * 但本模块跑在宿主仓库根目录的 scripts/ 下，CLI 二进制固定指向 <repoRoot>/server/bin/ailab-codebox。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根（本文件在 <root>/scripts/lib/ 下，向上两级） */
const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..')

/** ailab-codebox CLI 二进制目录（提交在仓库 server/bin/ailab-codebox/） */
export const BIN_DIR = join(REPO_ROOT, 'server', 'bin', 'ailab-codebox')

/** 凭据配置文件 ~/.ailab-codebox/config.yaml */
export const CFG_FILE = join(homedir(), '.ailab-codebox', 'config.yaml')

/** 默认镜像 / 规格（与 server 端 publish.ts 一致：codebox:v1.1 = image_id 2） */
export const CODEBOX_IMAGE_ID = 2
export const DEFAULT_CPU = 1
export const DEFAULT_MEMORY = 2048
export const DEFAULT_STORAGE = 20

/** CLI / ssh 调用失败 */
export class CodeboxError extends Error {
  constructor(message, cause) {
    super(message)
    this.name = 'CodeboxError'
    this.cause = cause
  }
}

/** 按平台/架构选 CLI 二进制文件名 */
export function cliBinaryName() {
  const { platform, arch } = process
  if (platform === 'win32') return 'ailab-codebox.exe'
  if (platform === 'darwin') return arch === 'arm64' ? 'ailab-codebox-darwin-arm64' : 'ailab-codebox-darwin-amd64'
  return 'ailab-codebox' // linux x86_64
}

/** 完整 CLI 路径 */
export function cliPath() {
  return join(BIN_DIR, cliBinaryName())
}

/** 读 config.yaml 里的字段值（幂等 init 判断用）。文件不存在或缺字段返回空串。 */
export function readCfgField(key) {
  if (!existsSync(CFG_FILE)) return ''
  const m = new RegExp(`^${key}:\\s*"?(.*?)"?\\s*$`, 'm').exec(readFileSync(CFG_FILE, 'utf8'))
  return m ? m[1] : ''
}

/**
 * 同步跑 ailab-codebox CLI，返回解析后的 JSON。非零退出/超时抛 CodeboxError。
 * @param {string[]} args    CLI 参数
 * @param {{timeout?: number, stage?: string}} opts
 * @returns {Record<string, unknown>}
 */
export function runCli(args, opts = {}) {
  const cli = cliPath()
  if (!existsSync(cli)) {
    throw new CodeboxError(`发布用的命令行工具不存在：${cli}`)
  }
  const r = spawnSync(cli, args, {
    encoding: 'utf8',
    timeout: opts.timeout ?? 60_000,
    maxBuffer: 20 * 1024 * 1024,
  })
  let json = null
  try {
    json = r.stdout?.trim() ? JSON.parse(r.stdout) : null
  } catch {
    /* 非 JSON 输出，保留原文 */
  }
  if (r.status !== 0) {
    const errJson = json && typeof json === 'object' ? json : null
    const msg = errJson?.error || r.stderr?.trim() || r.stdout?.trim() || `命令退出码 ${r.status}`
    throw new CodeboxError(`${opts.stage ?? '步骤'}失败：${msg}`)
  }
  return (json && typeof json === 'object' ? json : {}) 
}

/** 检测系统是否安装了 ssh 命令 */
export function sshAvailable() {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ssh'], { encoding: 'utf8' })
  return r.status === 0
}

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=20']

/**
 * 异步跑系统 ssh，对一个 host alias 执行远程命令。
 * @param {string} alias   ssh config 里的 Host 别名（= CodeBox name）
 * @param {string} command 远程要执行的命令
 * @param {{stdin?: string, timeout?: number, allowNonZero?: boolean}} opts
 */
export function runSsh(alias, command, opts = {}) {
  return new Promise((resolveP, rejectP) => {
    const cp = spawn('ssh', [...SSH_OPTS, alias, command], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    cp.stdout?.on('data', (d) => (stdout += d.toString()))
    cp.stderr?.on('data', (d) => (stderr += d.toString()))
    const timer = setTimeout(() => {
      cp.kill('SIGKILL')
      rejectP(new CodeboxError(`远程命令超时：ssh ${alias} "${command.slice(0, 40)}..."`))
    }, opts.timeout ?? 30_000)
    cp.on('error', (err) => {
      clearTimeout(timer)
      rejectP(new CodeboxError('无法执行 ssh 命令（系统可能未安装 OpenSSH）', err))
    })
    cp.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 && !opts.allowNonZero) {
        rejectP(new CodeboxError(`远程命令失败（ssh 退出码 ${code}）：${stderr.trim() || stdout.trim()}`))
      } else {
        resolveP({ stdout, stderr })
      }
    })
    if (opts.stdin !== undefined) {
      cp.stdin?.end(opts.stdin)
    } else {
      cp.stdin?.end()
    }
  })
}

/**
 * fire-and-forget 跑一条 ssh 命令：发送命令后只等固定时间就主动结束 ssh 进程，不等 close。
 * 用于「起后台服务」—— 远程 setsid 让服务脱离会话独立存活，但 ssh 子进程可能因后台进程
 * 继承 stdio 而不触发 close（卡住），此时命令已发出、服务已在跑，故主动 kill 释放本地进程，
 * 由调用方另行 curl 验证服务状态。
 */
export function fireAndForgetSsh(alias, command, settleMs = 3000) {
  return new Promise((resolveP) => {
    const cp = spawn('ssh', [...SSH_OPTS, alias, command], { stdio: ['pipe', 'ignore', 'ignore'] })
    cp.stdin?.end()
    const timer = setTimeout(() => {
      cp.removeAllListeners()
      cp.kill('SIGKILL')
      resolveP()
    }, settleMs)
    cp.on('error', () => {
      clearTimeout(timer)
      resolveP() // 不在此处抛错：服务是否真起来由后续 curl 验证判定
    })
  })
}

/**
 * 上传一个本地文件到容器（用系统 scp，复用 ailab-codebox open 写好的 ssh 别名）。
 *
 * scp 是文件传输的标准姿势，比「自己把文件喂进 ssh stdin」可靠得多（spawnSync 的
 * inputFile/input 喂二进制实测会传 0 字节，stdin 管道对大文件会背压卡死）。
 * scp 走独立的文件传输协议，无这些问题，且和 ssh 共用 ~/.ssh/config 别名免密。
 *
 * @param {string} alias       ssh/scp Host 别名（ailab-codebox open 写好）
 * @param {string} localFile   本地文件绝对路径
 * @param {string} remotePath  容器内目标路径
 * @param {{timeout?: number}} opts
 */
export function uploadFile(alias, localFile, remotePath, opts = {}) {
  const scpOpts = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=20']
  const r = spawnSync('scp', [...scpOpts, localFile, `${alias}:${remotePath}`], {
    encoding: 'utf8',
    timeout: opts.timeout ?? 120_000,
    shell: true, // Windows 下 scp 需走 shell 才能正确解析 host:path 和本地路径
  })
  // scp 在 Windows/Git Bash 下常以 exit 1 结束但实际成功（content 已到达），
  // 故不依赖 status 判定，只看 stderr 是否有真实报错
  const err = (r.stderr || '').trim()
  if (err && !/WARNING|post-quantum|store now|decrypt/i.test(err)) {
    throw new CodeboxError(`上传文件失败：${err}`)
  }
}

/**
 * 容器生命周期 5 步（与发布内容无关，任何 CodeBox 发布都用到）。
 * 返回 { alias, created }：alias 是 open 写好的 ssh Host 别名；created=true 表示本次新建了容器。
 *
 * @param {{endpoint: string, accessKey: string, secretKey: string}} cred  凭据
 * @param {string} codeName  CodeBox 名称
 * @returns {Promise<{alias: string, created: boolean}>}
 */
export async function ensureCodebox(cred, codeName) {
  /* ① init（幂等：凭据未变则跳过） */
  if (
    readCfgField('endpoint') !== cred.endpoint ||
    readCfgField('access_key') !== cred.accessKey ||
    readCfgField('secret_key') !== cred.secretKey
  ) {
    runCli(['init', '--endpoint', cred.endpoint, '--access-key', cred.accessKey, '--secret-key', cred.secretKey], {
      timeout: 30_000,
      stage: '初始化 AiLab 凭据',
    })
  }

  /* ② resolve：查是否已有同名 CodeBox */
  const listed = runCli(['list', '--keyword', codeName], { timeout: 30_000, stage: '查询 CodeBox' })
  const items = Array.isArray(listed.items) ? listed.items : Array.isArray(listed) ? listed : []
  const exists = items.some((c) => c?.name === codeName)

  /* ③ create（仅当不存在时） */
  let created = false
  if (!exists) {
    runCli(
      ['create', '--name', codeName, '--image-id', String(CODEBOX_IMAGE_ID), '--cpu', String(DEFAULT_CPU), '--memory', String(DEFAULT_MEMORY), '--storage', String(DEFAULT_STORAGE)],
      { timeout: 180_000, stage: '创建 CodeBox' }
    )
    created = true
  }

  /* ④ open：写 SSH managed block + 私钥，拿到 host_alias */
  const opened = runCli(['open', '--name', codeName], { timeout: 120_000, stage: '准备 CodeBox 访问' })
  const alias = (typeof opened.host_alias === 'string' && opened.host_alias) || codeName

  /* 需要系统 ssh 才能上传/起服务 */
  if (!sshAvailable()) {
    throw new CodeboxError('本机没有安装 ssh 命令，无法操作 CodeBox（请安装 OpenSSH 客户端）')
  }

  return { alias, created }
}

/**
 * 把容器内指定端口暴露到公网，返回 publish 原始 JSON。
 * @param {string} codeName
 * @param {number} containerPort
 * @returns {Record<string, unknown>}
 */
export function publishPort(codeName, containerPort) {
  return runCli(['publish', '--name', codeName, '--container-port', String(containerPort)], {
    timeout: 60_000,
    stage: '发布到公网',
  })
}

/**
 * 从项目目录名生成 DNS-safe 的 CodeBox name 后缀。
 * 规则：小写、非字母数字转 -、去噪音后缀、合并连续 -、去首尾 -；纯非 ASCII 兜底成 codebox。
 */
export function projectSlug(dir) {
  let s = dir
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-(plan|tdd|bash|test|demo)$/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return s || 'codebox'
}
