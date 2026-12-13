import { createEffect, createResource, createSignal, For, onCleanup, Show } from 'solid-js'
import { renderSVG } from 'uqr'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { client, explainApiError } from '../../lib/store/index.ts'
import { clockOf } from '../run/format.ts'
import { LoadState } from './LoadState.tsx'
import { OnOff } from './OnOff.tsx'
import { Field, Row } from './Row.tsx'

/** `GET /api/lan` 的答复，形状见服务端 `lan/access.ts` 的 `LanSnapshot`。 */
export interface LanSnapshot {
  enabled: boolean
  port: number
  listening: boolean
  error: string | null
  addresses: { name: string; address: string }[]
  address: string | null
  externalUrl: string | null
  url: string | null
  code: { code: string; expiresAt: number; url: string | null } | null
  devices: { id: string; name: string; pairedAt: number; lastSeenAt: number | null }[]
}

type LanPatch = Partial<{
  enabled: boolean
  port: number
  address: string
  externalUrl: string | null
}>

/** 有配对码时读取状态的间隔：配对码被使用或过期后，界面据此收起配对码并列出新设备。 */
const POLL_MS = 2000

/** 二维码保持白底黑码（样式见 `.lan-qr`）：深色模式下反色的二维码部分扫码软件无法识别。 */
export function qrImage(text: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(text, { border: 2 }))}`
}

function remaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function PairingCode(props: { code: NonNullable<LanSnapshot['code']>; now: number }) {
  return (
    <div class="setting-row lan-code">
      <Show when={props.code.url}>
        {(url) => (
          <div class="lan-qr">
            <img alt="配对二维码" src={qrImage(url())} />
          </div>
        )}
      </Show>
      <div class="lan-code-text">
        <span class="lan-code-digits">{props.code.code}</span>
        <span class="setting-row-hint">剩余 {remaining(props.code.expiresAt - props.now)}</span>
      </div>
    </div>
  )
}

function DeviceRows(props: {
  devices: LanSnapshot['devices']
  busy: boolean
  onRevoke: (id: string) => void
}) {
  return (
    <For each={props.devices}>
      {(d) => (
        <div class="setting-row">
          <div class="setting-row-text">
            <span class="setting-row-label">{d.name}</span>
            <span class="setting-row-hint">
              配对于 {clockOf(d.pairedAt)} · 最近访问 {d.lastSeenAt ? clockOf(d.lastSeenAt) : '无'}
            </span>
          </div>
          <div class="setting-row-control">
            <button
              class="btn-ghost sm"
              type="button"
              disabled={props.busy}
              onClick={() => props.onRevoke(d.id)}
            >
              吊销
            </button>
          </div>
        </div>
      )}
    </For>
  )
}

/**
 * 远程访问（局域网直连）：开关、访问地址、端口、外部地址、配对码与已配对的设备。只在本机的界面中出现：
 * 管理接口在远程监听器上返回 404（服务端 `api/lan.ts`）。
 *
 * 开关旁的一句是能力边界（B7）：明文传输与远程设备的能力范围在界面上没有第二处说明。
 */
export function LanSettings(props: { pollMs?: number }) {
  const [info, { mutate, refetch }] = createResource(() => client.api<LanSnapshot>('/api/lan'))
  suspendUntil(() => !info.loading)
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())

  /** 执行一次修改；失败时显示原因并重新读取，控件回到实际状态。 */
  const run = async (action: () => Promise<LanSnapshot>, fallback: string) => {
    setBusy(true)
    setFailure(null)
    try {
      mutate(await action())
    } catch (e) {
      setFailure(explainApiError(e, fallback))
      await client.api<LanSnapshot>('/api/lan').then(
        (next) => void mutate(next),
        () => undefined,
      )
    } finally {
      setBusy(false)
    }
  }
  const save = (patch: LanPatch) =>
    run(
      () => client.api<LanSnapshot>('/api/lan', { method: 'PUT', body: JSON.stringify(patch) }),
      '无法保存',
    )

  /*
   * 有配对码时每秒更新剩余时间，并定时读取状态。不要改用 resource 的 `refetch`：一次读取失败会使 resource 进入出错状态，
   * 本节只剩错误文字，轮询随之停止。
   */
  createEffect(() => {
    if (!loaded(info)?.code) return
    const tick = setInterval(() => setNow(Date.now()), 1000)
    const poll = setInterval(
      () =>
        void client.api<LanSnapshot>('/api/lan').then(
          (next) => void mutate(next),
          () => undefined,
        ),
      props.pollMs ?? POLL_MS,
    )
    onCleanup(() => {
      clearInterval(tick)
      clearInterval(poll)
    })
  })

  return (
    <section class="settings-block">
      <h3 class="settings-block-head">远程访问</h3>
      <Show
        when={loaded(info)}
        fallback={<LoadState error={info.error} onRetry={() => void refetch()} lines={1} />}
      >
        {(d) => (
          <div class="setting-rows">
            <Row
              label="允许其他设备访问"
              hint="局域网内以 HTTP 明文传输；已配对的设备具备与本机界面相同的全部能力。Windows 首次开启时，系统防火墙会询问是否允许。"
            >
              <OnOff
                label="远程访问"
                on={d().enabled}
                onPick={(on) => void save({ enabled: on })}
              />
            </Row>
            <Show when={d().enabled}>
              <Field label="访问地址">
                <Show
                  when={!d().externalUrl && d().addresses.length > 1}
                  fallback={<code class="field-path">{d().url ?? '未找到局域网地址'}</code>}
                >
                  <select
                    aria-label="访问地址"
                    disabled={busy()}
                    onChange={(e) => void save({ address: e.currentTarget.value })}
                  >
                    <For each={d().addresses}>
                      {(a) => (
                        <option value={a.address} selected={a.address === d().address}>
                          http://{a.address}:{d().port}（{a.name}）
                        </option>
                      )}
                    </For>
                  </select>
                </Show>
              </Field>
              <Row label="端口">
                <input
                  class="lan-port"
                  type="number"
                  aria-label="端口"
                  min={1}
                  max={65535}
                  value={d().port}
                  disabled={busy()}
                  onChange={(e) => void save({ port: Number(e.currentTarget.value) })}
                />
              </Row>
              <Field label="外部地址">
                <input
                  aria-label="外部地址"
                  placeholder="https://example.com"
                  value={d().externalUrl ?? ''}
                  disabled={busy()}
                  onChange={(e) => void save({ externalUrl: e.currentTarget.value.trim() || null })}
                />
              </Field>
              <Row label="配对新设备">
                <button
                  class="btn-ghost sm"
                  type="button"
                  disabled={busy() || !d().listening}
                  onClick={() =>
                    void run(
                      () => client.api<LanSnapshot>('/api/lan/code', { method: 'POST' }),
                      '无法生成配对码',
                    )
                  }
                >
                  {d().code ? '重新生成' : '生成配对码'}
                </button>
              </Row>
              <Show when={d().code}>{(c) => <PairingCode code={c()} now={now()} />}</Show>
              <DeviceRows
                devices={d().devices}
                busy={busy()}
                onRevoke={(id) =>
                  void run(
                    () =>
                      client.api<LanSnapshot>(`/api/lan/devices/${encodeURIComponent(id)}`, {
                        method: 'DELETE',
                      }),
                    '无法吊销',
                  )
                }
              />
            </Show>
            <Show when={failure() ?? d().error}>
              {(m) => <div class="setting-row settings-error">{m()}</div>}
            </Show>
          </div>
        )}
      </Show>
    </section>
  )
}
