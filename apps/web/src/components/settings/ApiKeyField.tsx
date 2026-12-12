import { createEffect, createSignal, on, Show } from 'solid-js'
import { ApiError } from '../../lib/client.ts'
import { client } from '../../lib/store/index.ts'
import { Field } from './Row.tsx'

/** 取回已保存的 key 的接口路径，与服务端 `api/config.ts` 的 `PROVIDER_KEY_PATH` 一致。 */
const PROVIDER_KEY_PATH = '/api/config/provider-key'

/**
 * 接口的 API Key：输入新值后失焦即保存；已保存的 key 经「显示」按钮取回，显示在输入框中并可复制。
 *
 * 明文不随配置下发（读接口只有 `hasApiKey`），只在点击「显示」时按接口名取回一个，保存在本组件内，
 * 切换接口或点击「隐藏」时清除。经远程访问打开的界面没有「显示」按钮：服务端不向远程访问提供该路径。
 * 输入框在保存成功后才清空：保存失败时保留输入，用户无需重新粘贴。
 */
export function ApiKeyField(props: {
  /** 接口名。 */
  provider: string
  hasApiKey: boolean
  /** 保存一个新的 key，结果为失败原因，已保存时为 null。 */
  onSave: (apiKey: string) => Promise<string | null>
}) {
  /** 已取回并显示的 key；没有显示时为 null。 */
  const [shown, setShown] = createSignal<string | null>(null)
  const [copied, setCopied] = createSignal(false)
  /** 「显示」取回失败的原因，只属于当前接口。 */
  const [revealError, setRevealError] = createSignal<string | null>(null)
  let input!: HTMLInputElement

  // 切换到另一个接口时不保留上一个接口的明文与取回失败的原因。
  createEffect(
    on(
      () => props.provider,
      () => {
        setShown(null)
        setCopied(false)
        setRevealError(null)
        if (input) input.value = ''
      },
      { defer: true },
    ),
  )

  const reveal = async () => {
    setRevealError(null)
    const provider = props.provider
    try {
      const { apiKey } = await client.api<{ apiKey: string }>(PROVIDER_KEY_PATH, {
        method: 'POST',
        body: JSON.stringify({ provider }),
      })
      if (provider !== props.provider) return
      setShown(apiKey)
      input.value = apiKey
    } catch (e) {
      if (provider !== props.provider) return
      setRevealError(
        `无法显示 API Key：${e instanceof ApiError || e instanceof Error ? e.message : String(e)}`,
      )
    }
  }
  const hide = () => {
    setShown(null)
    setCopied(false)
    input.value = ''
  }
  const copy = async () => {
    const key = shown()
    if (key === null) return
    await navigator.clipboard.writeText(key)
    setCopied(true)
  }

  return (
    <Field label="API Key">
      <div class="key-field">
        <input
          ref={input}
          type={shown() === null ? 'password' : 'text'}
          aria-label="API Key"
          placeholder={props.hasApiKey ? '已设置（留空则保持不变）' : '未设置'}
          onInput={() => setCopied(false)}
          onBlur={(e) => {
            const value = e.currentTarget.value
            // 留空表示保持原值，因此不发送空串：空串会被视为清除 key。显示出的原值未改动时同样不保存。
            if (!value || value === shown()) return
            void props.onSave(value).then((failure) => {
              if (failure === null && input.value === value) hide()
            })
          }}
        />
        <Show when={props.hasApiKey && client.origin === 'desktop'}>
          <Show
            when={shown() !== null}
            fallback={
              <button class="btn-ghost sm" type="button" onClick={() => void reveal()}>
                显示
              </button>
            }
          >
            <button class="btn-ghost sm" type="button" onClick={() => void copy()}>
              {copied() ? '已复制' : '复制'}
            </button>
            <button class="btn-ghost sm" type="button" onClick={hide}>
              隐藏
            </button>
          </Show>
        </Show>
      </div>
      <Show when={revealError()}>{(m) => <div class="settings-error">{m()}</div>}</Show>
    </Field>
  )
}
