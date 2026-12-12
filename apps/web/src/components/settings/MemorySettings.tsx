import { createResource, createSignal, For, Show } from 'solid-js'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { sessionSignal } from '../../lib/session.ts'
import {
  deleteMemory,
  extensionsRevision,
  loadMemory,
  type Scope,
  workspace,
} from '../../lib/store/index.ts'
import { createConfirm } from '../confirm-target.tsx'
import { IconTrash } from '../Icons.tsx'
import { LoadState } from './LoadState.tsx'
import { MemoryEditor } from './MemoryEditor.tsx'
import { EmptyBox, EntryCard, Section } from './Page.tsx'
import { ScopeTabs, ShadowTag } from './Scope.tsx'

/**
 * 编辑区的对象：`entry` 为键名时修改该条，为 `null` 时新建；整体为 `null` 时显示列表。
 * 放在模块中，理由同 `MemoryEditor` 的草稿：关闭设置后重新打开，仍显示关闭前的编辑区。
 * 记录打开时的项目：切换项目后不显示，项目层的同名条目属于另一个目录。
 */
const [editing, setEditing] = createSignal<{
  workspace: string | null
  entry: string | null
} | null>(null)
const openEditor = (entry: string | null) =>
  setEditing({ workspace: workspace()?.id ?? null, entry })
const editingHere = () => {
  const target = editing()
  return target && target.workspace === (workspace()?.id ?? null) ? target : null
}

/**
 * 记忆。
 *
 * 按层分列。条目属于当前仓库还是全局生效，是用户在本页首先要确认的问题，
 * 合并去重后该信息即丢失。因此由标签页选择层级，列表只列出该层的条目。
 *
 * 被高优先级层覆盖的条目仍列在各自所属的层中，并附加 `ShadowTag`：
 * 不列出时，无法查明全局修改未生效的原因；不附加标记时，界面等于声明
 * 一条未生效的内容正在生效。
 *
 * 可以新建、修改正文与删除。点击条目打开编辑区（`MemoryEditor`），「新增」打开空白的编辑区；
 * 编辑区打开期间不显示列表，新建的条目写入当前查看的层。页头显示该层的目录，卡片显示键名，两者拼接即为文件路径。
 */
export default function MemorySettings() {
  // 会话中的记忆工具写入后 `extensionsRevision` 递增，本页随之重新读取。
  const [mem, { refetch }] = createResource(extensionsRevision, loadMemory)
  suspendUntil(() => !mem.loading)
  /** 当前查看的层级。新建的条目也写入该层，因为用户正在查看它。 */
  const [scope, setScope] = sessionSignal<Scope>('qywork.settings.memory.scope', 'project')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const rows = () => loaded(mem)?.entries.filter((e) => e.scope === scope()) ?? []

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    try {
      await fn()
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  /** 删除一条记忆之前的确认：文件随即删除，无法恢复。 */
  const removal = createConfirm<{ key: string; scope: Scope }>({
    title: (e) => `删除记忆「${e.key}」？`,
    confirmLabel: '删除',
    run: (e) =>
      void run(async () => {
        await deleteMemory(e.key, e.scope)
        await refetch()
      }),
  })

  /**
   * 本页的操作按钮。路径行与空状态框共用同一份定义：两处分别编写时容易只修改
   * 一处，而列表为空时界面显示的是空状态框中的定义。
   */
  const Actions = () => (
    <button class="btn-ghost sm" type="button" onClick={() => openEditor(null)}>
      新增
    </button>
  )

  // 使用 `loaded()` 而不是 `mem()`：删除条目后需要重新获取，重新获取期间保留上一份数据，列表不会短暂清空；
  // 出错时返回 undefined，由下方的 `LoadState` 处理。
  return (
    <Show
      when={loaded(mem)}
      fallback={<LoadState error={mem.error} onRetry={() => void refetch()} />}
    >
      {(m) => (
        <>
          <ScopeTabs
            value={scope()}
            onChange={(s) => {
              setScope(s)
              setEditing(null)
              setError(null)
            }}
            dirs={m().dirs}
            actions={
              <Show when={!editingHere()}>
                <Actions />
              </Show>
            }
          />

          <Show
            when={editingHere()}
            keyed
            fallback={
              <Section>
                <Show
                  when={rows().length > 0}
                  fallback={<EmptyBox label="该层没有记忆" actions={<Actions />} />}
                >
                  <div class="entry-list">
                    <For each={rows()}>
                      {(e) => (
                        <EntryCard
                          name={e.key}
                          desc={e.preview}
                          badge={<Show when={e.shadowedBy}>{(by) => <ShadowTag by={by()} />}</Show>}
                          onOpen={() => openEditor(e.key)}
                          actions={
                            <button
                              class="icon-btn"
                              type="button"
                              aria-label={`删除记忆 ${e.key}`}
                              data-tip="删除"
                              disabled={busy()}
                              onClick={() => removal.ask(e)}
                            >
                              <IconTrash size={13} />
                            </button>
                          }
                        />
                      )}
                    </For>
                  </div>
                </Show>
              </Section>
            }
          >
            {(target) => (
              <MemoryEditor
                scope={scope()}
                entry={target.entry}
                maxChars={m().maxChars}
                onClose={(saved) => {
                  setEditing(null)
                  if (saved) void refetch()
                }}
              />
            )}
          </Show>

          <removal.Dialog />

          <Show when={error()}>{(msg) => <p class="settings-notices bad">{msg()}</p>}</Show>
        </>
      )}
    </Show>
  )
}
