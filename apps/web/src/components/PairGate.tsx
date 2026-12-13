import { createResource, createSignal, onMount, Show } from 'solid-js'
import { saveDeviceToken } from '../lib/client.ts'
import { client, explainApiError, isDesktopShell, state } from '../lib/store/index.ts'

/**
 * 取出并从地址栏清除二维码带来的配对码（`#p=`）：配对码留在地址栏中会随浏览器历史与截图泄露，
 * 刷新后再次提交的码已经作废。
 */
function takeCode(): string {
  const code = new URLSearchParams(location.hash.replace(/^#/, '')).get('p') ?? ''
  if (code) history.replaceState(null, '', `${location.pathname}${location.search}`)
  return code
}

/**
 * 配对页：经远程访问打开、本设备尚未配对或令牌已被吊销时覆盖整个窗口。输入电脑上显示的配对码，
 * 或扫描电脑上的二维码打开本页（地址带配对码，打开后自动提交）。配对成功后保存设备令牌并刷新页面。
 *
 * 配对接口只在局域网监听器上存在（GET 返回电脑的名称）：读取失败时本页不出现，不显示一个必然失败的表单（B5）。
 */
function PairForm() {
  const [host] = createResource(() => client.api<{ name: string }>('/api/pair').catch(() => null))
  const [code, setCode] = createSignal(takeCode())
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      const { token } = await client.api<{ token: string }>('/api/pair', {
        method: 'POST',
        body: JSON.stringify({ code: code() }),
      })
      saveDeviceToken(token)
      location.reload()
    } catch (e) {
      setError(explainApiError(e, '配对失败'))
      setBusy(false)
    }
  }
  onMount(() => {
    if (code()) void submit()
  })

  return (
    <Show when={host()}>
      {(h) => (
        <div class="pair-gate">
          <form
            class="pair-gate-card"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <h1 class="pair-gate-title truncate">{h().name}</h1>
            <input
              class="pair-gate-code"
              aria-label="配对码"
              placeholder="配对码"
              inputmode="numeric"
              autocomplete="one-time-code"
              maxLength={6}
              value={code()}
              onInput={(e) => setCode(e.currentTarget.value.replace(/\D/g, ''))}
            />
            <button class="btn-primary" type="submit" disabled={busy() || code().length !== 6}>
              配对
            </button>
            <p class="pair-gate-error" role="alert">
              {error()}
            </p>
          </form>
        </div>
      )}
    </Show>
  )
}

/** 桌面外壳中不出现：外壳经标准输入取得进程令牌，没有配对的步骤。 */
export function PairGate() {
  return (
    <Show when={!isDesktopShell() && state.connection === 'unauthorized'}>
      <PairForm />
    </Show>
  )
}
