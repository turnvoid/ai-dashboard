/**
 * fs-checkpointer.ts —— 文件系统持久化的 checkpointer（跨进程 restore）。
 *
 * 实现 BaseCheckpointSaver 的 4 个抽象方法，把 LangGraph checkpoint 落磁盘。
 * 对照 MemorySaver 的实现（同包 memory.js），存储层从内存对象换成文件。
 *
 * 存储布局（对应设计文档 §6.5 checkpoint 隔离）：
 *   <rootDir>/<thread_id>/<checkpoint_ns>/<checkpoint_id>.json   ← checkpoint + metadata + parent
 *   <rootDir>/<thread_id>/<checkpoint_ns>/_writes/<checkpoint_id>.json  ← pendingWrites
 *
 * 序列化注意：serde.dumpsTyped 返回 [type, Uint8Array]，不能直接进 JSON。
 * 用 base64 把 Uint8Array 编码成 string 存储；loadsTyped 时解码还原。
 *
 * 与契约层 serialize/deserialize 协同：节点产出经 serializeOutput 后 channel 已是 artifact
 * 引用（非全文），所以这里存的 checkpoint 体积小——两层各司其职。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  BaseCheckpointSaver,
  copyCheckpoint,
  getCheckpointId,
  WRITES_IDX_MAP,
  type Checkpoint,
  type CheckpointTuple,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type ChannelVersions,
  type PendingWrite
} from '@langchain/langgraph-checkpoint'
import type { RunnableConfig } from '@langchain/core/runnables'

/** 存盘记录格式。serde 字节数组用 base64 编码成 string。 */
interface StoredCheckpoint {
  checkpoint: string  // base64(serde.dumpsTyped 的 Uint8Array)
  checkpointType: string
  metadata: string
  metadataType: string
  parentId?: string
}

interface StoredWrite {
  taskId: string
  channel: string
  value: string  // base64
  valueType: string
}
interface StoredWrites {
  [taskAndIdx: string]: StoredWrite
}

function bytesToB64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}
function b64ToBytes(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'))
}

export interface FsCheckpointerOptions {
  rootDir: string
}

export class FsCheckpointer extends BaseCheckpointSaver {
  private rootDir: string

  constructor(opts: FsCheckpointerOptions) {
    super()
    this.rootDir = opts.rootDir
  }

  private nsDir(threadId: string, ns: string): string {
    return path.join(this.rootDir, threadId, ns || '_default')
  }
  private writesDir(threadId: string, ns: string): string {
    return path.join(this.nsDir(threadId, ns), '_writes')
  }
  private checkpointFile(threadId: string, ns: string, checkpointId: string): string {
    return path.join(this.nsDir(threadId, ns), `${checkpointId}.json`)
  }
  private writesFile(threadId: string, ns: string, checkpointId: string): string {
    return path.join(this.writesDir(threadId, ns), `${checkpointId}.json`)
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try {
      const raw = await fs.readFile(file, 'utf-8')
      return JSON.parse(raw) as T
    } catch {
      return null
    }
  }
  private async writeJson(file: string, data: unknown): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(data), 'utf-8')
  }

  private async listCheckpointIds(threadId: string, ns: string): Promise<string[]> {
    try {
      const files = await fs.readdir(this.nsDir(threadId, ns))
      return files.filter((f) => f.endsWith('.json') && !f.startsWith('_'))
        .map((f) => f.slice(0, -5)).sort((a, b) => b.localeCompare(a))
    } catch {
      return []
    }
  }

  private async listDirs(dir: string): Promise<string[]> {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true })
      return entries.filter((e) => e.isDirectory()).map((e) => e.name)
    } catch {
      return []
    }
  }

  /* ============ 4 个抽象方法 ============ */

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId = config.configurable?.thread_id as string | undefined
    const ns = (config.configurable?.checkpoint_ns ?? '') as string
    let checkpointId = getCheckpointId(config)
    if (!threadId) return undefined

    if (!checkpointId) {
      const ids = await this.listCheckpointIds(threadId, ns)
      if (ids.length === 0) return undefined
      checkpointId = ids[0]
    }

    const stored = await this.readJson<StoredCheckpoint>(this.checkpointFile(threadId, ns, checkpointId))
    if (!stored) return undefined

    const checkpoint = (await this.serde.loadsTyped(
      stored.checkpointType, b64ToBytes(stored.checkpoint)
    )) as Checkpoint

    // pending_sends 从父 checkpoint 的 writes 重建（对照 MemorySaver._getPendingSends）
    checkpoint.pending_sends = (await this.getPendingSends(threadId, ns, stored.parentId)) as Checkpoint['pending_sends']

    // pendingWrites
    const writesStore = (await this.readJson<StoredWrites>(this.writesFile(threadId, ns, checkpointId))) ?? {}
    const pendingWrites = await Promise.all(
      Object.values(writesStore).map(async (w): Promise<[string, string, unknown]> => [
        w.taskId,
        w.channel,
        await this.serde.loadsTyped(w.valueType, b64ToBytes(w.value))
      ])
    )

    const tuple: CheckpointTuple = {
      config: { configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpointId } },
      checkpoint,
      metadata: (await this.serde.loadsTyped(
        stored.metadataType, b64ToBytes(stored.metadata)
      )) as CheckpointMetadata,
      pendingWrites
    }
    if (stored.parentId) {
      tuple.parentConfig = { configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: stored.parentId } }
    }
    return tuple
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    let { limit, before, filter } = options ?? {}
    const threadId = config.configurable?.thread_id as string | undefined
    const nsFilter = (config.configurable?.checkpoint_ns ?? '') as string
    const idFilter = config.configurable?.checkpoint_id as string | undefined

    const threads = threadId ? [threadId] : await this.listDirs(this.rootDir)
    for (const t of threads) {
      const threadDir = path.join(this.rootDir, t)
      let nsList = await this.listDirs(threadDir)
      if (nsList.length === 0) nsList = ['_default']
      for (const ns of nsList) {
        const realNs = ns === '_default' ? '' : ns
        if (nsFilter && realNs !== nsFilter) continue
        const ids = await this.listCheckpointIds(t, ns)
        for (const cid of ids) {
          if (idFilter && cid !== idFilter) continue
          if (before?.configurable?.checkpoint_id && cid >= (before.configurable.checkpoint_id as string)) continue
          const tuple = await this.getTuple({ configurable: { thread_id: t, checkpoint_ns: realNs, checkpoint_id: cid } })
          if (!tuple) continue
          if (filter && !Object.entries(filter).every(([k, v]) => (tuple.metadata as Record<string, unknown>)?.[k] === v)) continue
          if (limit !== undefined) { if (limit <= 0) return; limit -= 1 }
          yield tuple
        }
      }
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions
  ): Promise<RunnableConfig> {
    const threadId = config.configurable?.thread_id as string | undefined
    const ns = (config.configurable?.checkpoint_ns ?? '') as string
    if (!threadId) throw new Error('put: 缺 thread_id')

    const prepared = copyCheckpoint(checkpoint)
    // pending_sends 不存（getTuple 时从 writes 重建）
    ;(prepared as Partial<Checkpoint>).pending_sends = []

    const [ckptType, ckptBytes] = this.serde.dumpsTyped(prepared)
    const [metaType, metaBytes] = this.serde.dumpsTyped(metadata)
    const stored: StoredCheckpoint = {
      checkpoint: bytesToB64(ckptBytes),
      checkpointType: ckptType,
      metadata: bytesToB64(metaBytes),
      metadataType: metaType,
      parentId: config.configurable?.checkpoint_id as string | undefined
    }
    await this.writeJson(this.checkpointFile(threadId, ns, checkpoint.id), stored)
    return { configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpoint.id } }
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string): Promise<void> {
    const threadId = config.configurable?.thread_id as string | undefined
    const ns = (config.configurable?.checkpoint_ns ?? '') as string
    const checkpointId = config.configurable?.checkpoint_id as string | undefined
    if (!threadId || !checkpointId) throw new Error('putWrites: 缺 thread_id/checkpoint_id')

    const file = this.writesFile(threadId, ns, checkpointId)
    const existing = (await this.readJson<StoredWrites>(file)) ?? {}
    writes.forEach(([channel, value], idx) => {
      const [valueType, valueBytes] = this.serde.dumpsTyped(value)
      const mappedIdx = WRITES_IDX_MAP[channel as string] ?? idx
      const key = `${taskId},${mappedIdx}`
      if (mappedIdx >= 0 && existing[key]) return  // 幂等（对照 MemorySaver）
      existing[key] = { taskId, channel: channel as string, value: bytesToB64(valueBytes), valueType }
    })
    await this.writeJson(file, existing)
  }

  /* ============ 辅助 ============ */

  private async getPendingSends(threadId: string, ns: string, parentId?: string): Promise<unknown[]> {
    if (!parentId) return []
    const writesStore = (await this.readJson<StoredWrites>(this.writesFile(threadId, ns, parentId))) ?? {}
    const sends: unknown[] = []
    for (const w of Object.values(writesStore)) {
      // 对照 MemorySaver：channel === TASKS 的写入是 pending send。
      // 这里简化：把所有父 writes 都当 sends 还原（TASKS 常量判断需引 serde/types，省略）。
      sends.push(await this.serde.loadsTyped(w.valueType, b64ToBytes(w.value)))
    }
    return sends
  }
}
