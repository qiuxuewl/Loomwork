import { definePort } from '@qywork/agent'

/**
 * 会话读取文件时该文件的内容记录。写入前的新鲜度校验依赖它。
 *
 * **为什么必须是端口，不能放入 `state`。** `state` 是 **run 内的临时状态**（投递额度、计划快照均在其
 * 中，前者每次决策时重新建立），而读取记录的生命周期应为**整条会话**：模型上一轮读取、本轮直接修改是正常
 * 用法，记录绑定在 run 上意味着每轮首次修改文件必然先以「未读取过」失败一次。服务端**每条消息新建
 * 一个 Session**，进程中没有可绑定的会话级生命周期，因此生命周期由装配方管理（runtime 使用账本按会话
 * 存储），此处只约定形状。
 *
 * 可选：未注入时工具退化为 run 内记录，这是**更严格**的一侧（每轮要求重新读取一次），
 * 未注入不会放宽任何边界。
 */
export interface FileReadPort {
  /** 读取过时返回读取时的内容哈希，否则返回 null。 */
  seen(path: string): string | null
  /** 记录刚读取（或刚写入）的内容哈希。 */
  mark(path: string, hash: string): void
}

export const FileReadPort = definePort<FileReadPort>('reads')

/**
 * 文件检查点：文件工具在本轮（以注入的用户输入分段）首次修改一个路径之前记录它的原内容，写入成功之后记录写入后的内容摘要。
 * 撤回时据此把文件还原到撤回点之前，并只覆盖或删除内容仍是模型最后写入的文件。
 *
 * 只有按路径编辑文件的工具调用它（`write_file`、`edit_file`、`run_command` 的 `files`、`write_office`、
 * `export_office_pdf`）；命令自身对文件的修改不经过文件工具，不在记录范围内。
 *
 * 可选：未注入时不记录，工具照常写入。
 */
export interface FileCheckpointPort {
  /**
   * 记录 `path`（解析后的绝对路径，与 `FileReadPort` 同一口径）在写入之前的字节，`null` 表示该路径不存在。
   * 本段已记录过该路径时不做任何事（段由实现方按本轮最近一条注入的用户输入划分）。在路径判定与内容校验之后、写入之前调用；抛出时调用方不得写入：
   * 写入一个无法还原的文件，撤回时该文件会被静默遗漏。
   */
  capture(path: string, before: Uint8Array | null): void
  /**
   * 记录 `path` 在本次写入成功之后的内容摘要：磁盘上该路径内容的 SHA-256，小写十六进制。在 `capture` 之后、写入成功之后调用，
   * 写入失败时不调用。实现不抛出：记录失败时该路径在撤回时按未记录处理（不覆盖、不删除），本次写入的结果不变。
   */
  written(path: string, sha256: string): void
}

export const FileCheckpointPort = definePort<FileCheckpointPort>('checkpoints')
