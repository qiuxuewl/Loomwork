import {
  HOOK_EVENTS,
  HOOK_TIMEOUT_DEFAULT,
  HOOK_TIMEOUT_MAX,
  type HookEntry,
  type HookEvent,
  TOOL_HOOK_EVENTS,
} from '@qywork/core'
import { createSignal, For, Index, Show } from 'solid-js'
import { suspendUntil } from '../../lib/resource.ts'
import { createConfirm } from '../confirm-target.tsx'
import { IconTrash } from '../Icons.tsx'
import {
  config,
  configError,
  configSettled,
  ensureConfig,
  reloadConfig,
  replaceConfig,
} from './configStore.ts'
import { addHook, replaceHook, withEnabled } from './hook-edits.ts'
import { LoadState } from './LoadState.tsx'
import { OnOff } from './OnOff.tsx'
import { EntryCard, Section } from './Page.tsx'

/** 各时机的名称。分区标题用配置中的取值：运行面板中的执行事实与钩子收到的 `event` 都是这个名称。 */
const EVENT_DESC: Record<HookEvent, string> = {
  PreToolUse: '工具执行前',
  PostToolUse: '工具执行后',
  UserPromptSubmit: '发送消息时',
  Stop: '本轮将结束时',
}

/**
 * 正在编辑的钩子：`target` 是打开编辑区时该位置上的条目，保存时据它核对条目未在其他位置修改；为 null 表示在 `event` 一组中新增。
 */
type Editing = { event: HookEvent; target: { index: number; hook: HookEntry } | null }

/**
 * 钩子：按时机分组列出全局配置中的钩子，在页内新增、修改、删除与启用停用。
 *
 * 每次修改都经 `replaceConfig` 整份写入 `/api/config`，与其他设置项同一条写入路径；服务端校验不通过时返回 422，
 * 原因显示在出错的位置：编辑区的保存显示在编辑区中，开关与删除显示在页面末尾。保存后下一次执行钩子即使用新配置。
 */
export default function HooksSettings() {
  ensureConfig()
  suspendUntil(configSettled)
  const [editing, setEditing] = createSignal<Editing | null>(null)
  const [error, setError] = createSignal<string | null>(null)

  const entries = (event: HookEvent) =>
    (config()?.hooks ?? []).flatMap((hook, index) =>
      hook.event === event ? [{ hook, index }] : [],
    )
  /** 位置 `index` 上正在编辑的条目；该位置未在编辑时为 null。 */
  const editingAt = (index: number) => {
    const target = editing()?.target
    return target?.index === index ? target : null
  }

  const apply = async (edit: Parameters<typeof replaceConfig>[0]) => {
    setError(null)
    setError(await replaceConfig(edit))
  }

  const removal = createConfirm<{ index: number; hook: HookEntry }>({
    title: (t) => `删除钩子「${t.hook.command}」？`,
    confirmLabel: '删除',
    run: (t) => void apply(replaceHook(t.index, t.hook, null)),
  })

  return (
    <Show
      when={config()}
      fallback={<LoadState error={configError()} onRetry={() => void reloadConfig()} />}
    >
      <For each={HOOK_EVENTS}>
        {(event) => (
          <Section
            title={event}
            desc={EVENT_DESC[event]}
            actions={
              <button
                class="btn-ghost sm"
                type="button"
                aria-label={`新增 ${event} 钩子`}
                onClick={() => setEditing({ event, target: null })}
              >
                新增
              </button>
            }
          >
            <div class="entry-list">
              {/*
               * 按位置渲染，不要改为 <For>：`entries` 每次读取配置都生成新的对象，<For> 按引用匹配，
               * 保存时的乐观更新、失败后的回滚与重新读取都会重建整行，编辑区随之重建，已输入的内容与失败原因丢失。
               */}
              <Index each={entries(event)}>
                {(entry) => (
                  <Show
                    when={editingAt(entry().index)}
                    fallback={
                      <EntryCard
                        name={entry().hook.command}
                        {...(describe(entry().hook) ? { desc: describe(entry().hook) } : {})}
                        onOpen={() => setEditing({ event, target: entry() })}
                        actions={
                          <>
                            <OnOff
                              label={`启用钩子 ${entry().hook.command}`}
                              on={entry().hook.enabled !== false}
                              onPick={(on) => {
                                const { index, hook } = entry()
                                void apply(replaceHook(index, hook, withEnabled(hook, on)))
                              }}
                            />
                            <button
                              class="icon-btn"
                              type="button"
                              aria-label={`删除钩子 ${entry().hook.command}`}
                              data-tip="删除"
                              onClick={() => removal.ask(entry())}
                            >
                              <IconTrash size={13} />
                            </button>
                          </>
                        }
                      />
                    }
                  >
                    {(target) => (
                      <HookEditor
                        event={event}
                        initial={target().hook}
                        onSave={(next) =>
                          replaceConfig(replaceHook(target().index, target().hook, next))
                        }
                        onClose={() => setEditing(null)}
                      />
                    )}
                  </Show>
                )}
              </Index>
              <Show when={editing()?.event === event && editing()?.target === null}>
                <HookEditor
                  event={event}
                  onSave={(next) => replaceConfig(addHook(next))}
                  onClose={() => setEditing(null)}
                />
              </Show>
            </div>
          </Section>
        )}
      </For>
      <removal.Dialog />
      <Show when={error()}>{(e) => <p class="settings-notices bad">{e()}</p>}</Show>
    </Show>
  )
}

/** 条目的说明：工具时机的匹配规则（缺省为全部工具）与设置过的超时。 */
function describe(hook: HookEntry): string {
  const parts = TOOL_HOOK_EVENTS.includes(hook.event) ? [hook.matcher || '全部工具'] : []
  if (hook.timeout !== undefined) parts.push(`${hook.timeout} 秒`)
  return parts.join(' · ')
}

/**
 * 一条钩子的编辑区：命令、匹配规则（只有工具时机）与超时。保存成功后关闭，失败时保留输入并显示服务端给出的原因。
 * 修改时保留原条目的启用状态。
 */
function HookEditor(props: {
  event: HookEvent
  initial?: HookEntry
  /** 返回失败原因，成功时为 null。 */
  onSave: (hook: HookEntry) => Promise<string | null>
  onClose: () => void
}) {
  const [command, setCommand] = createSignal(props.initial?.command ?? '')
  const [matcher, setMatcher] = createSignal(props.initial?.matcher ?? '')
  const [timeout, setTimeoutText] = createSignal(
    props.initial?.timeout === undefined ? '' : String(props.initial.timeout),
  )
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const forTools = TOOL_HOOK_EVENTS.includes(props.event)

  const save = async () => {
    setBusy(true)
    setError(null)
    // 超时按输入原样提交，由服务端校验：非整数与越界的值以 422 拒绝并给出原因。
    const seconds = timeout().trim()
    const hook: HookEntry = {
      event: props.event,
      command: command().trim(),
      ...(forTools && matcher().trim() ? { matcher: matcher().trim() } : {}),
      ...(seconds ? { timeout: Number(seconds) } : {}),
      ...(props.initial?.enabled === false ? { enabled: false } : {}),
    }
    const failure = await props.onSave(hook)
    setBusy(false)
    if (failure === null) props.onClose()
    else setError(failure)
  }

  return (
    <div class="hook-edit">
      <label class="hook-edit-field">
        命令
        <input
          class="hook-edit-input"
          type="text"
          spellcheck={false}
          value={command()}
          onInput={(e) => setCommand(e.currentTarget.value)}
        />
      </label>
      <Show when={forTools}>
        <label class="hook-edit-field">
          匹配的工具
          <input
            class="hook-edit-input"
            type="text"
            spellcheck={false}
            placeholder="全部工具"
            value={matcher()}
            onInput={(e) => setMatcher(e.currentTarget.value)}
          />
        </label>
      </Show>
      <label class="hook-edit-field">
        超时（秒）
        <input
          class="hook-edit-input"
          type="number"
          min={1}
          max={HOOK_TIMEOUT_MAX}
          placeholder={String(HOOK_TIMEOUT_DEFAULT)}
          value={timeout()}
          onInput={(e) => setTimeoutText(e.currentTarget.value)}
        />
      </label>
      <Show when={error()}>{(e) => <p class="hook-edit-error">{e()}</p>}</Show>
      <div class="hook-edit-actions">
        <button class="btn-ghost sm" type="button" onClick={() => props.onClose()}>
          取消
        </button>
        <button
          class="btn-primary sm"
          type="button"
          disabled={busy() || !command().trim()}
          onClick={() => void save()}
        >
          保存
        </button>
      </div>
    </div>
  )
}
