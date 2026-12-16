import { createEffect, createResource, createSignal, Show } from 'solid-js'
import { ApiError } from '../../lib/client.ts'
import { loaded } from '../../lib/resource.ts'
import { loadMemoryEntry, type Scope, saveMemoryEntry, workspace } from '../../lib/store/index.ts'
import { DocEditor } from './DocEditor.tsx'
import { LoadState } from './LoadState.tsx'

/** 一条记忆尚未保存的内容。`text` 为 `null` 表示正文尚未修改，显示已保存的正文；`name` 只用于新建。 */
interface MemoryDraft {
  name: string
  text: string | null
}

/**
 * 尚未保存的记忆，按「层 + 键名」记录，新建的条目键名为空串；项目层另按项目区分，各项目的同名条目是不同的文件。
 *
 * 放在模块中而不放在组件中，理由同「提示词」页：关闭设置、切换类目或层级时编辑区卸载，放在组件中的草稿随之丢失。
 * 保存成功或取消时移除对应的记录。
 */
const [drafts, setDrafts] = createSignal<Record<string, MemoryDraft>>({})

/**
 * 一条记忆的编辑区：修改已有条目的正文，或新建一条。
 *
 * 正文从 `scope` 指定的层读取，不按优先级查找：被项目层覆盖的全局记忆同样在全局一栏中打开和修改。
 * 新建时名称由用户填写，服务端按记忆的文件名规则规范化；保存后回到列表，列表显示的是实际的键名。
 * 修改已有条目时名称不可改：键名即文件名，改名等于新建一条并保留原条目。
 */
export function MemoryEditor(props: {
  scope: Scope
  /** 要修改的条目的键名；`null` 表示新建。 */
  entry: string | null
  maxChars: number
  /** 关闭编辑区。`saved` 为真时列表需要重新读取。 */
  onClose: (saved: boolean) => void
}) {
  // 新建时来源为 null，不发起读取。
  const [stored, { mutate, refetch }] = createResource(
    () => props.entry,
    (key) => loadMemoryEntry(key, props.scope).then((r) => r.content),
  )
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const slot = () =>
    [props.scope === 'project' ? (workspace()?.id ?? '') : '', props.scope, props.entry ?? ''].join(
      '\n',
    )
  const draft = (): MemoryDraft => drafts()[slot()] ?? { name: '', text: null }
  const edit = (change: Partial<MemoryDraft>) =>
    setDrafts((all) => ({ ...all, [slot()]: { ...draft(), ...change } }))
  /** 本次打开编辑区后已保存过：之后取消时列表同样需要重新读取。 */
  let savedOnce = false
  const close = (saved: boolean) => {
    setDrafts(({ [slot()]: _closed, ...rest }) => rest)
    props.onClose(saved || savedOnce)
  }

  const original = () => (props.entry === null ? '' : (loaded(stored) ?? ''))
  const text = () => draft().text ?? original()
  const key = () => props.entry ?? draft().name.trim()

  // 条目已不存在（已被删除）时回到列表并重新读取，不停留在只有「重试」的读取失败提示上。
  createEffect(() => {
    if (stored.error instanceof ApiError && stored.error.status === 404) close(true)
  })

  /**
   * 保存请求期间继续输入时不关闭编辑区：关闭会删除草稿，这段输入随之丢失。此时已保存的正文作为比较的基准，
   * 继续输入的部分保留为草稿。
   */
  const save = async () => {
    const submitted = text()
    setBusy(true)
    try {
      await saveMemoryEntry(key(), props.scope, submitted)
      savedOnce = true
      if (text() === submitted) close(true)
      else if (props.entry !== null) mutate(submitted)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Show
      when={props.entry === null || loaded(stored) !== undefined}
      fallback={<LoadState error={stored.error} onRetry={() => void refetch()} />}
    >
      <div class="memory-edit">
        <Show
          when={props.entry}
          fallback={
            <input
              class="memory-edit-name"
              type="text"
              aria-label="名称"
              placeholder="名称"
              maxLength={60}
              value={draft().name}
              onInput={(e) => edit({ name: e.currentTarget.value })}
            />
          }
        >
          {(entry) => <span class="entry-name">{entry()}</span>}
        </Show>
        <DocEditor
          label="记忆正文"
          text={text()}
          maxChars={props.maxChars}
          dirty={text().trim() !== original().trim() && text().trim() !== '' && key() !== ''}
          busy={busy()}
          error={error()}
          onText={(next) => edit({ text: next })}
          onSave={() => void save()}
          onCancel={() => close(false)}
        />
      </div>
    </Show>
  )
}
