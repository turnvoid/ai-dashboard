# publish:codebox —— 把整个 Web 项目发布到 CodeBox

把 **整个 Web 项目**（client 静态前端 + server Node 服务，含完整复刻能力）发布到一个
AiLab CodeBox 容器，容器内起长驻 Node 服务对外提供公网可访问的 Web 站点。

> 与现有的「大屏单文件发布」（`server/src/ailab/publish.ts`）不同：那个只发单个大屏 HTML +
> python 起静态服务；`publish:codebox` 发的是 **Web 项目本身**，容器里跑的是真正的 server 进程。

## 前置条件

- **凭据文件**：仓库根 `.codebox-aksk.json`（已 gitignore），数组格式：
  ```json
  [
    { "name": "account-1", "endpoint": "http://59.37.133.154", "accessKey": "ak_xxx", "secretKey": "sk_xxx" }
  ]
  ```
  可配多套（如不同账号/配额），发布时选一套。`name` 可省略（按序号选）。
- **本机有 `ssh` 命令**：Windows 需启用 OpenSSH 客户端；macOS/Linux 默认有。
- **宿主能构建项目**：node ≥ 20，`server` 和 `client` 的 `node_modules` 已装。

## 用法

```bash
# 交互选一套凭据（默认）
npm run publish:codebox

# 按 name 或序号选（1 = 第一条）
npm run publish:codebox -- --profile account-1
npm run publish:codebox -- --profile 1

# 跳过宿主构建（dist 已存在，加速）
npm run publish:codebox -- --no-build

# 跳过容器内装依赖（复刻功能会降级，仅 server）
npm run publish:codebox -- --no-deps
```

## 8 步流程（脚本自动执行）

| 步 | 动作 | 说明 |
|---|---|---|
| ① 选凭据 | 读 `.codebox-aksk.json`，选一套 | 无 `--profile` 时交互选 |
| ② 宿主构建 | `npm run build`（server + client） | 注入 `VITE_API_BASE=/` 让前端走同源 http 模式 |
| ③ 容器生命周期 | init / list / create / open | 复用同名 CodeBox（不存在才建）；`open` 写好 ssh alias |
| ④ 打包上传 | tar 打包 `dist` + 依赖清单 → 上传解包 | 容器布局 `/workspace/{server,client,loop-engine}` |
| ⑤ **幂等装依赖** | 探测 `node_modules` + 浏览器，**已装就跳过** | 见下方幂等机制 |
| ⑥ 起 server | `PORT=9229 node dist/server/src/index.js` | setsid 后台运行 + curl `/healthz` 探活 |
| ⑦ publish | 暴露容器 9229 到公网 | 拿到 `public_url` |
| ⑧ 输出 | 打印访问地址 + 首次/复用标记 | — |

## 幂等机制（核心优化）

**复用同一个 CodeBox 容器，装依赖只发生一次。**

每次发布第⑤步先探测容器内：
- `server/node_modules/express` —— 运行时依赖是否就绪
- `~/.cache/ms-playwright/chromium-*` —— playwright 浏览器是否就绪

| 依赖 | 浏览器 | 动作 | 耗时 |
|---|---|---|---|
| ✓ | ✓ | **完全跳过**，直接传新代码 + 重启 | 秒级 |
| ✓ | ✗ | 只补 `npx playwright install chromium` | 中 |
| ✗ | — | `npm install --omit=dev`（可能再补浏览器） | 慢（首次数分钟） |

→ 只有第一次发布慢。后续发布同一个容器只传新 dist + 重启 server，秒级完成。
容器被删则重新探测、重装（幂等）。

## 端口链路

```
用户浏览器  →  公网 public_url (http://59.37.133.154:<host_port>)
                      ↑ publish 返回
             宿主机 :host_port  (AiLab 自动分配)
                      ↓
             容器内 127.0.0.1:9229  (create 预置的 debug 端口)
                      ↓
             node dist/server/src/index.js (PORT=9229)
                      ↓
             express 服务：/api/* + 静态托管 client/dist（同源）
```

- server 监听 9229（复用 create 预置的 debug 端口，publish 能直接暴露）。
- 前端 SPA 与 API **同源同端口**（都在 9229），用相对地址访问 API，无需知道公网 host_port。

## 容器内目录布局

```
/workspace/
├── server/
│   ├── dist/              # 编译产物（含 loop-engine，已编进 dist）
│   ├── prompts/           # ★ LLM prompt 文件（运行时资源，prompts.ts 按 cwd/prompts 读，不编译进 dist）
│   ├── bin/ailab-codebox/ # ★ codebox CLI（Linux 二进制，Web 端「发布大屏」功能用；只带 linux 版省空间）
│   ├── package.json       # 装依赖用（loop-engine 行会被抠掉）
│   ├── node_modules/      # 容器内 npm install 装的（幂等保留）
│   └── data/              # 运行时自动建（dashboards/sessions/events/previews）
├── client/
│   ├── dist/              # 前端构建产物（WEB_CLIENT_DIR 指向它，server 同源托管）
│   ├── templates/         # 模板源（server 启动 syncTemplates 要读）
│   └── public/            # covers（封面种子）+ preview（种子大屏 mock HTML，boot 时 copyPreview 要读）
└── loop-engine/
    └── package.json       # file: 依赖占位（实际源码已在 server/dist 内）
```

server 启动时 `cwd=/workspace/server`，满足代码里的 `cwd/prompts`、`cwd/bin`、`cwd/data`、
`../client/templates`、`../client/public/*` 相对路径假设。

> ⚠️ prompts 和 bin 是**运行时必需的资源目录**，不在编译产物 dist 里。打包遗漏会导致
> 「prompt 文件缺失」或「发布大屏」功能不可用。脚本已自动打包这两个目录。

## 上传方式（scp）

项目文件**一次性打成 tar.gz，用系统 `scp` 上传，容器内解包**——不拆多次、不自己管 stdin。

`ailab-codebox open` 已在 `~/.ssh/config` 写好别名（如 `ai-dashboard`），`scp` 和 `ssh` 共用此别名免密。
故上传就是一条 `scp 本地包 ai-dashboard:/tmp/`，比「自己把文件喂进 ssh stdin」可靠得多
（spawnSync 的 inputFile/input 喂二进制实测会传 0 字节，stdin 管道对大文件会背压卡死）。

## 关于 playwright / sharp（复刻能力）

- **sharp**：图片裁剪（参考图局部放大精读用），通过 `npm install` 装预编译 Linux 二进制。
- **playwright chromium**：无头浏览器（生成结果截图比对用），约 300MB，首次单独装。
- 两者都不是 server 启动的硬依赖：装不上时 `probeReplicaEnv` 自动降级，server 仍能启动，
  只是「照着参考图复刻大屏」功能不可用。本脚本默认会装上以保留完整能力，用 `--no-deps` 可跳过。

## 已知约束

- **无持久化**：CodeBox 容器删了，`server/data/`（用户生成的大屏数据）就丢了。幂等重建可恢复服务，
  但运行期数据无法留存。如需保留，自行导出 `server/data/` 或外挂卷。
- **公网 IP 固定** `59.37.133.154`，host_port 每次分配可能不同（脚本最后会打印实际地址）。
- **凭据明文落本地**（`.codebox-aksk.json` + `~/.ailab-codebox/config.yaml`），已 gitignore 防入库。

## 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| 装依赖卡住不报错 | 容器默认 `~/.npmrc` 指向内网源（如 `npm.uedc.sangfor.com.cn`），容器访问不到。脚本已自动覆盖为公网源；若仍卡，手动 `ssh ai-dashboard "echo 'registry=https://registry.npmjs.org/' > ~/.npmrc"` |
| server 起不来 | 脚本会打印 `/tmp/server.log` 末尾。常见：① 缺 client/public/preview 种子文件（打包已含）② 依赖缺失 |
| 浏览器下载极慢/卡 0% | 官方 `cdn.playwright.dev` 国内访问不稳。脚本已改用 npmmirror 镜像（`PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright`）。**注意：下载中途不要打断重试**，否则每次从 0 开始 |
| publish 无公网地址 | AiLab 侧问题，换 profile 或稍后重试 |
| 找不到凭据文件 | 在仓库根创建 `.codebox-aksk.json`（见上方格式） |

## 已知的容器环境坑（脚本均已自动处理）

实跑验证中发现、并已在脚本里规避的坑：

1. **容器 npm 默认内网源**：codebox 镜像的 `~/.npmrc` 写死了 `npm.uedc.sangfor.com.cn`（内网），容器访问不到 → `npm install`/`npx` 全卡死。**脚本在装依赖前先覆盖 `~/.npmrc` 为公网源**。
2. **playwright 官方 CDN 慢**：`cdn.playwright.dev` 国内下载 184MB 极慢（数分钟仅 10%）。**脚本用 npmmirror 镜像**，稳定快速。
3. **大输出/大文件卡 ssh 管道**：`npm install` 输出大、tar 包是二进制，通过 Node 的 stdin/stdout 管道会背压卡死。**npm 输出重定向到文件**，**上传用 `spawnSync` 的 `inputFile`**。
4. **后台进程让 ssh 退出 255**：起 server 时 `&` + `disown` 会让 ssh 异常退出（命令没送达）。**用 `setsid` + `</dev/null` 彻底脱离 + fire-and-forget**，再单独 curl 探活。
5. **Windows 路径冒号**：Git Bash 下 `D:\...` 被 `tar` 误判为 `host:path`。**打包时 cwd 切到临时目录用相对路径**。
6. **种子预览文件缺失**：`boot()` 的 `copyPreview` 要读 `client/public/preview/*.html`，打包必须含整个 `client/public/`。

## 依赖安装策略（幂等设计说明）

**为什么在容器内装依赖，而非宿主打包上传？**
因为原生二进制按平台编译——宿主是 Windows，装的是 win32 版的 sharp/playwright；容器是 Linux，跑不了 Windows 的二进制。必须让容器在自己的 Linux 平台上 `npm install`，才能拿到正确的 `.node` 文件。

**幂等**：复用同一容器时，探测到 `node_modules` + `ms-playwright/chromium` 已存在就跳过安装，只传新代码 + 重启 server。只有首次慢。容器被删则重新探测、重装。

