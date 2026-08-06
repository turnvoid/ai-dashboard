> ⚠️ **SUPERSEDED** — 本篇已整合进 [../DESIGN.md](../DESIGN.md)，仅作历史模块详解保留。

# 存储设计

> AI 大屏生成工作台 · 设计文档 · 第 03 篇
> 关联：[00-overview](00-overview.md)（三铁律是核心原则之一）、[01-orchestration](01-orchestration.md)（checkpoint）
> 本篇讲透三类数据（业务/产物/流程态）如何分别存储、如何隔离、如何保证一致性。

---

## 一、它解决什么问题（设计哲学）

系统的数据有三类，性质截然不同，混存必乱：

| 数据类 | 例子 | 体积 | 访问模式 | 一致性要求 |
|---|---|---|---|---|
| **业务数据** | 大屏列表、版本元信息、对话消息、配置 | 小（KB 级） | 随机读写、需查询 | 强一致（事务） |
| **产物数据** | Vue 工程源码、data.json、截图 | 大（数十 KB~MB） | 整体读写、不查询 | 与业务表原子（铁律②） |
| **流程态** | LangGraph checkpoint（channel values + interrupt） | 中（KB 级，产物已外存） | 顺序追加、按 thread 读 | 框架自管（黑盒） |

### 1.1 核心哲学：产物与记忆分离（三铁律）

这是 [00-overview](00-overview.md) 原则2，本模块是它的主战场。一句话：**记忆（业务表/checkpoint）只存产物的路径引用，产物全文存文件系统**。

**为什么**：一次大屏生成的 Vue 工程可达数十 KB。若塞进数据库行，版本表爆炸、回退复制成本高、checkpoint 序列化变慢。产物外存 + 路径引用是业界共识（Git objects 在 FS，commit 在 DB；S3 存对象，DB 存 key）。

### 1.2 三铁律（所有持久化操作的生死线）

| 铁律 | 含义 | 落地 |
|---|---|---|
| **① 不回写 live refs** | 序列化记忆时只读产物、写文件、存路径引用 | 编排层 serializeOutput（[01](01-orchestration.md) §3.3） |
| **② 落盘失败不设指针** | 产物写盘 + 记忆写库必须原子，失败则当前版本指针不更新 | VersionService.commit 用 SQLite 事务包"写 FS + 写表" |
| **③ 终态清指针删目录** | 流程结束/失败/回退时清运行态指针 + 删临时产物 | finish/失败/rollback 调 deleteThread + 删 runtime 目录（保留已提交版本） |

### 1.3 隔离哲学：tenant 前缀

所有业务数据按 `accountId` 隔离。文件系统用 **tenant 打头的路径前缀**（`artifacts/<accountId>/...`），这是 S3 多租户指南的 prefix-per-tenant 共识，隔离边界清晰、路径穿越可防（校验 accountId 不含 `../`）。

---

## 二、三类存储的分工

```
┌─ SQLite（app.db）─────────────────────────┐
│  业务数据：accounts/sessions/dashboards/   │
│  versions/chat_messages/events/配置表      │
│  特点：事务、查询、account_id 隔离          │
└───────────────────────────────────────────┘
┌─ 文件系统（artifacts/）───────────────────┐
│  产物数据：Vue 工程/data.json/截图          │
│  特点：整体读写、tenant 前缀、DB 存路径引用 │
└───────────────────────────────────────────┘
┌─ checkpoint（checkpoints/）隔离区─────────┐
│  流程态：LangGraph checkpoint（黑盒）       │
│  特点：框架自管、不进业务库、唯一桥=thread_id│
└───────────────────────────────────────────┘
```

**为什么业务用 SQLite 而非 JSON 文件**（demo 时代是 JSON）：单用户场景 SQLite 够用、零运维、原生事务（保证铁律②）、better-sqlite3 同步 API 简单。JSON 文件无事务、无并发安全，是 demo 的债。

---

## 三、数据库设计（ER 图 + DDL）

### 3.1 ER 图

```mermaid
erDiagram
    accounts ||--o{ dashboards : owns
    accounts ||--o{ sessions : owns
    accounts ||--o{ mcp_data_sources : owns
    accounts ||--|| model_settings : has
    accounts ||--|| publish_configs : has
    accounts ||--|| quota : has

    dashboards ||--o{ versions : has
    dashboards ||--o{ sessions : has
    dashboards }o--|| versions : "current_version"

    sessions ||--o{ chat_messages : has
    sessions ||--o{ events : has

    versions }o--o| versions : "parent_version (回退源)"

    accounts {
        TEXT id PK
        TEXT name
        INTEGER created_at
    }
    dashboards {
        TEXT id PK
        TEXT account_id FK
        TEXT name
        TEXT status "generating|completed|published|needs_attention"
        TEXT cover_path
        TEXT current_version_id FK
        INTEGER created_at
        INTEGER updated_at
    }
    versions {
        TEXT id PK
        TEXT dashboard_id FK
        TEXT label
        TEXT project_path "产物目录引用"
        TEXT data_path
        TEXT graph_memory "GraphState快照JSON"
        INTEGER published
        TEXT public_url
        INTEGER is_current
        TEXT parent_version_id FK
        INTEGER created_at
    }
    sessions {
        TEXT id PK
        TEXT account_id FK
        TEXT dashboard_id FK
        TEXT status "idle|running|suspended|blocked|committing"
        TEXT current_version_id FK
        INTEGER created_at
        INTEGER updated_at
    }
    chat_messages {
        TEXT id PK
        TEXT session_id FK
        TEXT kind "user|agent|clarification|problem|system"
        TEXT payload "JSON"
        INTEGER seq
        INTEGER created_at
    }
    events {
        INTEGER id PK
        TEXT session_id FK
        INTEGER seq
        TEXT type
        TEXT payload "JSON"
        INTEGER created_at
    }
```

### 3.2 设计要点

**所有业务表带 `account_id` 外键**——用户隔离的物理落地。查询必带 account_id 条件，防越权。

**versions 表的关键列**：
- `project_path`：Vue 工程目录的路径引用（取代 demo 的 html_path）。可空（无产物的草稿版本）。**这是铁律①的体现——DB 存路径，产物在 FS**。
- `data_path`：data.json 路径。
- `graph_memory`：提交时冻结的 GraphState 快照（JSON）。供 Loop 流程图 Tab 展示决策历史、edit 恢复上轮决策。
- `parent_version_id`：回退 = 新建版本指向源版本。
- `is_current`：当前版本标记（一个 dashboard 只有一个 current）。

**events 表的 `UNIQUE(session_id, seq)`**——SSE Last-Event-ID 补发的依据。客户端断线重连带 `Last-Event-ID: <seq>`，服务端补发 `seq > id` 的事件。

**chat_messages 五型联合**：用 `kind` 区分 user/agent/clarification/problem/system，`payload` 存 JSON（各型 schema 不同）。不单独建 Blocker/Issue 表，序列化进 problem 型 payload。

**密钥列存 cipher 不存明文**：model_settings.api_key、mcp_data_sources.creds、publish_configs.secret_key 都是 `_cipher` 后缀列，AES-256-GCM 加密（详见 [06-infra](06-infra.md) §密钥保管）。

### 3.3 完整 DDL

```sql
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id),
  status TEXT NOT NULL CHECK(status IN ('idle','running','suspended','blocked','committing')),
  current_version_id TEXT REFERENCES versions(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_account ON sessions(account_id);
CREATE INDEX idx_sessions_dashboard ON sessions(dashboard_id);

CREATE TABLE dashboards (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('generating','completed','published','needs_attention')),
  cover_path TEXT,
  current_version_id TEXT REFERENCES versions(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_dashboards_account ON dashboards(account_id);

CREATE TABLE versions (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  project_path TEXT,                       -- Vue 工程目录引用（可空）
  data_path TEXT,                          -- data.json 路径
  screenshot_path TEXT,
  graph_memory TEXT,                       -- GraphState 快照 JSON
  published INTEGER NOT NULL DEFAULT 0,
  public_url TEXT,
  is_current INTEGER NOT NULL DEFAULT 0,
  parent_version_id TEXT REFERENCES versions(id),
  created_at INTEGER NOT NULL,
  codegen_meta TEXT                        -- CodegenMeta JSON
);
CREATE INDEX idx_versions_dashboard ON versions(dashboard_id);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('user','agent','clarification','problem','system')),
  payload TEXT NOT NULL,                   -- JSON（五型联合）
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_messages_session_seq ON chat_messages(session_id, seq);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,                   -- JSON（SSE 事件 payload）
  created_at INTEGER NOT NULL,
  UNIQUE(session_id, seq)                  -- SSE Last-Event-ID 补发依据
);

CREATE TABLE mcp_data_sources (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  auth_type TEXT NOT NULL CHECK(auth_type IN ('none','bearer','header','hmac')),
  creds_cipher TEXT,                       -- 加密存储
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_datasources_account ON mcp_data_sources(account_id);

CREATE TABLE model_settings (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  provider TEXT,
  api_base TEXT,
  api_key_cipher TEXT,                     -- 加密存储
  model TEXT,
  planner TEXT,                            -- RoleModelConfig JSON
  coder TEXT,
  vision TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE publish_configs (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  target TEXT NOT NULL DEFAULT 'local',
  local_host TEXT,
  endpoint TEXT,
  access_key TEXT,
  secret_key_cipher TEXT,                  -- 加密存储
  updated_at INTEGER NOT NULL
);

CREATE TABLE quota (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  max_dashboards INTEGER NOT NULL DEFAULT 10,
  updated_at INTEGER NOT NULL
);
```

---

## 四、文件系统布局

```
data/
├── app.db                              # SQLite 业务库（§三）
├── checkpoints/
│   └── <thread_id>.json                # LangGraph checkpoint（隔离区，黑盒）
└── artifacts/
    └── <accountId>/                    # ★ tenant 打头（隔离边界）
        ├── uploads/<YYYY>/<MM>/<uuid>.png   # 用户上传附件
        └── dashboards/<dashboardId>/
            ├── cover.png
            └── versions/<versionId>/        # versionId = UUID（散列友好）
                ├── project/                  # Vue 工程源码
                │   ├── package.json (受信) / vite.config.ts (受信) / tsconfig.json (受信)
                │   ├── index.html (受信) / .codegen.json
                │   └── src/...（详见 [02-output](02-output.md) §九）
                ├── data.json                 # 真数据（fetch 产物）
                ├── data-used.json            # 数据源元信息
                ├── graph-state.json          # = versions.graph_memory 文件副本
                └── screenshot.png
```

### 4.1 三条布局规则（对齐业界共识）
1. **tenant 打头**（`<accountId>/`）：S3 prefix-per-tenant 共识，隔离边界清晰
2. **按内容类型分目录**（dashboards/uploads）：便于配额/清理按类型操作
3. **UUID 命名 versionId**：散列友好（避免热点）、防冲突、防路径穿越

### 4.2 data.json 双位置
权威位置 `<verId>/data.json`（versions.data_path 指向）；`project/src/data/data.json` 是构建时拷贝（非软链，Windows 兼容）。

---

## 五、存储抽象层（StorageAdapter）

### 5.1 设计：接口隔离实现
业务层（services/nodes）只依赖 `Storage` 接口，不认识 SQLite/FS 细节。实现可换（fs-storage 现状，未来可换其他）。

### 5.2 接口关键方法
```ts
interface Storage {
  // 业务数据（→ SQLite repos）
  // 产物数据（→ FS）
  writeVueProject(accountId, dashboardId, versionId, files): Promise<string>  // 返回 project_path 引用
  readVueProject(accountId, dashboardId, versionId): VueProjectFiles | null
  writeDataFile(...): void
  readDataFileText(...): string | null
  // 通用产物
  writeArtifact(...): void
  readArtifact(...): string | null
  // 清理
  removeVersionDir(accountId, dashboardId, versionId): void
}
```

**关键**：`writeVueProject` 返回路径引用（如 `'artifacts/<acct>/.../project/'`），这个引用进 versions.project_path。这是铁律①的落地——方法内部写文件，返回引用，不把全文给业务层。

### 5.3 ArtifactWriter（编排层的产物落盘）
编排层节点产出后，`serializeOutput` 调 ArtifactWriter 落盘（[01](01-orchestration.md) §3.3）。ArtifactWriter 是 Storage 的一个切面：
- 单文件产物（dataBlock/dataFile）：写文件返回文件名引用
- 多文件 Vue 工程：JSON.stringify(files) 传入，writer 内部 parse 逐文件写盘 + 注入受信模板，返回 `'project/'` 引用

---

## 六、VersionService.commit（三铁律的会合点）

这是整个存储模块最关键的方法——产物落盘 + 业务表更新必须原子。

### 6.1 流程
```
VersionService.commit({accountId, dashboardId, versionId, files, dataJson, graphMemory}):
  开启 SQLite 事务
    try:
      1. writeVueProject → project_path（写 FS）
      2. writeDataFile → data_path（写 FS）
      3. INSERT versions (...) VALUES (..., project_path, data_path, graph_memory, ...)（写 DB）
      4. UPDATE dashboards SET current_version_id = versionId（设指针）
      5. UPDATE sessions SET current_version_id = versionId
    commit 事务
    catch（任何失败，含 FS 写失败）:
      rollback 事务 → current_version_id 不更新（铁律②）
      删除半成品 project/ 目录（铁律③ 部分）
      抛错
```

### 6.2 为什么 FS 写失败能被 SQLite 事务回滚
FS 写在事务内的 try 里。若 writeVueProject 抛错（磁盘满/权限），事务还没 commit，DB 无改动；catch 里删半成品目录。最终效果：要么全成（FS+DB 都更新），要么全不成（FS 清理 + DB 零改动）。这就是铁律②的原子性保证。

### 6.3 回退（rollback）的语义
回退 = 新建版本（parent_version_id 指向源），复制源版本产物为新版本。**不调引擎**（它是"落定正式版本"的产品行为，不是流程推进）。复制 project/ + data.json + graph_memory，INSERT 新 versions 行。

---

## 七、FsCheckpointer（流程态存储，隔离区）

### 7.1 设计：黑盒隔离
继承 LangGraph `BaseCheckpointSaver`（5 个 async 方法）。存 `data/checkpoints/<thread_id>.json`。**业务代码从不直接查它**，只经 `graph.stream/invoke`。唯一桥梁：`Session.id = thread_id`。

### 7.2 为什么单独存不进业务库
- checkpoint 格式由 LangGraph 定义，演进时不该污染业务 schema
- checkpoint 含 interrupt 状态/versions_seen 等框架内部态，业务不关心
- 业务查询不需要扫 checkpoint（隔离区不参与业务查询）

### 7.3 三铁律在 checkpoint 的体现
- **①**：checkpoint 只持久化经 serializeOutput 降级后的 channel（产物已是路径引用）
- **②**：checkpoint put 抛错上传播；VersionService.commit 事务失败不更新指针
- **③**：finish/失败/rollback 调 `deleteThread(threadId)` 删 checkpoint 文件

---

## 八、与其他模块的集成

| 集成点 | 协作模块 | 如何集成 |
|---|---|---|
| 节点产物落盘 | 编排层 [01](01-orchestration.md) | serializeOutput 调 ArtifactWriter（Storage 切面） |
| 版本提交 | 编排层 finish 节点 | finish 调 VersionService.commit（事务） |
| 流程恢复 | 编排层 | graph.stream 经 FsCheckpointer 自动恢复 |
| 产物读取（导出/预览） | 产物层 [02](02-output.md) | VersionService.getWithProject 读 project_path |
| 隔离 | 基础设施 [06](06-infra.md) | 所有方法首参 accountId，middleware 注入 principal |
| 密钥加解密 | 基础设施 [06](06-infra.md) | repo 层透明加解密 _cipher 列 |

**关键集成原则**：存储模块是"被动服务"——它提供原子操作（VersionService.commit）和读写接口，不主动发起任何业务流程。编排层驱动何时提交，存储层保证提交的原子性和隔离性。
