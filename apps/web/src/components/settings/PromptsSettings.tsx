import { createResource, createSignal, For, Show } from 'solid-js'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { sessionSignal } from '../../lib/session.ts'
import {
  type InstructionFileEntry,
  loadInstructions,
  saveInstruction,
} from '../../lib/store/index.ts'
import { DocEditor } from './DocEditor.tsx'
import { LoadState } from './LoadState.tsx'
import { PathLine } from './Page.tsx'

/**
 * 尚未保存的正文，按文件名记录。
 *
 * 放在模块中而不放在组件中：按 Esc 或点击遮罩关闭设置时组件卸载，放在组件中的草稿随之丢失；
 * 放在模块中时重新打开设置仍是关闭前的内容。保存成功后移除对应的记录。
 */
const [drafts, setDrafts] = createSignal<Record<string, string>>({})

/** 各位置的说明：正文进入上下文的位置在界面上只有此处标明。 */
const PLACEMENT_NOTE: Record<InstructionFileEntry['placement'], string> = {
  system: '追加在内置系统提示词之后，上下文增长与压缩后重申',
  run_start: '每条消息开始时附在消息之后',
}

/**
 * 提示词：用户编写的几份文件，正文按各自的位置进入上下文。
 *
 * 文件清单、顺序、位置、字符上限与所在目录由服务端给出，本页不列举文件名：服务端与会话读取的是同一份清单，
 * 本页另行列举时可能显示一份模型不读取的文件。
 */
export default function PromptsSettings() {
  const [data, { mutate, refetch }] = createResource(loadInstructions)
  suspendUntil(() => !data.loading)
  /** 当前查看的文件名。空串或清单中没有时取第一份。 */
  const [tab, setTab] = sessionSignal<string>('qywork.settings.prompts.file', '')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const current = () => {
    const files = loaded(data)?.files ?? []
    return files.find((f) => f.name === tab()) ?? files[0]
  }
  const text = (file: { name: string; content: string }) => drafts()[file.name] ?? file.content

  const save = async (file: { name: string; content: string }) => {
    const next = text(file)
    setBusy(true)
    try {
      await saveInstruction(file.name, next)
      mutate(
        (prev) =>
          prev && {
            ...prev,
            files: prev.files.map((f) => (f.name === file.name ? { ...f, content: next } : f)),
          },
      )
      // 只删除与提交的正文相同的草稿：保存请求期间继续输入的正文仍是未保存的草稿。
      setDrafts((all) => {
        if (all[file.name] !== next) return all
        const { [file.name]: _saved, ...rest } = all
        return rest
      })
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Show
      when={loaded(data)}
      fallback={<LoadState error={data.error} onRetry={() => void refetch()} />}
    >
      {(d) => (
        <>
          <div class="scope-tabs">
            <div class="scope-tab-strip">
              <For each={d().files}>
                {(f) => (
                  <button
                    class="scope-tab"
                    classList={{ active: current()?.name === f.name }}
                    type="button"
                    onClick={() => {
                      setTab(f.name)
                      setError(null)
                    }}
                  >
                    {f.name}
                  </button>
                )}
              </For>
            </div>
            <div class="scope-tail">
              <PathLine path={d().dir} />
            </div>
          </div>

          {/* 不按文件重建编辑区：保存后文件对象更新，重建会使输入框失去焦点。 */}
          <Show when={current()}>
            {(file) => (
              <>
                <p class="field-hint">{PLACEMENT_NOTE[file().placement]}</p>
                <DocEditor
                  label={file().name}
                  text={text(file())}
                  maxChars={file().maxChars}
                  dirty={text(file()) !== file().content}
                  busy={busy()}
                  error={error()}
                  onText={(next) => setDrafts((all) => ({ ...all, [file().name]: next }))}
                  onSave={() => void save(file())}
                />
              </>
            )}
          </Show>
        </>
      )}
    </Show>
  )
}
