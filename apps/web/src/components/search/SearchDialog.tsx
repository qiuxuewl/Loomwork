/**
 * 会话搜索：左栏的「搜索」与 Ctrl+K 打开，范围是全部项目的会话。
 *
 * - 输入时查询，停止输入 `DEBOUNCE_MS` 后发出；新的请求发出时中止上一个，只采用最后一次的响应。
 *   没有达到最短字数（`SEARCH_MIN_CHARS`）的词时不查询。
 * - 每行是会话标题、所属项目、时间与命中片段；标题命中时标出标题中的命中，不再重复片段。
 * - ↑↓ 选择，Enter 或点击打开该会话并定位到命中的那一条（`openSearchHit`）；Esc 关闭。
 * - 尺寸固定，结果在框内滚动；样式为独立的 `.search-dialog` 规则，不与其他浮层共用选择器。
 */

import {
  type ConversationSearchHit,
  type ConversationSearchResponse,
  SEARCH_MIN_CHARS,
} from '@qywork/core'
import { createSignal, For, type JSX, onCleanup, onMount, Show } from 'solid-js'
import { closeOnBack } from '../../lib/back-stack.ts'
import { composing } from '../../lib/input/composing.ts'
import {
  explainApiError,
  holdOverlay,
  searchConversations,
  setSearchOpen,
} from '../../lib/store/index.ts'
import { fmtWhen } from '../../lib/when.ts'
import { IconSearch } from '../Icons.tsx'

/** 停止输入到发出查询的间隔。 */
const DEBOUNCE_MS = 200

/** 是否有达到最短字数的词；与服务端切分查询词的方式相同（按空白切分）。 */
const searchable = (text: string): boolean =>
  text
    .trim()
    .split(/\s+/)
    .some((word) => [...word].length >= SEARCH_MIN_CHARS)

/** 按 `[起, 止)` 区间把文字中的命中处包在 `<mark>` 中。 */
function Highlighted(props: { text: string; ranges: [number, number][] }): JSX.Element {
  const parts = () => {
    const out: { text: string; hit: boolean }[] = []
    let at = 0
    for (const [start, end] of props.ranges) {
      if (start > at) out.push({ text: props.text.slice(at, start), hit: false })
      out.push({ text: props.text.slice(start, end), hit: true })
      at = end
    }
    if (at < props.text.length) out.push({ text: props.text.slice(at), hit: false })
    return out
  }
  return <For each={parts()}>{(part) => (part.hit ? <mark>{part.text}</mark> : part.text)}</For>
}

export function SearchDialog(props: { onOpen: (hit: ConversationSearchHit) => void }) {
  // 内置浏览器页是原生子视图，渲染在所有 DOM 之上；浮层打开时需先将其移出可视区。
  holdOverlay(() => true)
  const close = () => setSearchOpen(false)
  closeOnBack(() => true, close)

  const [result, setResult] = createSignal<ConversationSearchResponse | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [active, setActive] = createSignal(0)
  let input!: HTMLInputElement
  let list!: HTMLDivElement
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight: AbortController | null = null

  const run = async (query: string) => {
    inflight?.abort()
    const controller = new AbortController()
    inflight = controller
    try {
      const res = await searchConversations(query, controller.signal)
      if (inflight !== controller) return
      setResult(res)
      setError(null)
      setActive(0)
      list.scrollTop = 0
    } catch (e) {
      if (inflight !== controller) return
      setError(explainApiError(e, '搜索失败'))
    }
  }

  const onInput = (value: string) => {
    clearTimeout(timer)
    if (!searchable(value)) {
      inflight?.abort()
      inflight = null
      setResult(null)
      setError(null)
      return
    }
    timer = setTimeout(() => void run(value), DEBOUNCE_MS)
  }
  onCleanup(() => {
    clearTimeout(timer)
    inflight?.abort()
  })

  const hits = () => result()?.hits ?? []
  const open = (hit: ConversationSearchHit | undefined) => {
    if (!hit) return
    close()
    props.onOpen(hit)
  }
  /** 选中项移动后保持在列表可见范围内。 */
  const select = (index: number) => {
    const count = hits().length
    if (count === 0) return
    const next = (index + count) % count
    setActive(next)
    list.children[next]?.scrollIntoView?.({ block: 'nearest' })
  }

  onMount(() => input.focus())

  const progress = () => {
    const index = result()?.index
    return index && !index.complete ? Math.floor(index.progress * 100) : null
  }

  return (
    <>
      <button class="backdrop-close" type="button" aria-label="取消" onClick={close} />
      <div class="sheet-backdrop pass-through">
        <div class="search-dialog" role="dialog" aria-modal="true" aria-label="搜索">
          <div class="search-dialog-field">
            <IconSearch size={15} />
            <input
              ref={input}
              type="search"
              placeholder="搜索会话"
              spellcheck={false}
              aria-controls="search-dialog-results"
              aria-activedescendant={hits().length ? `search-hit-${active()}` : undefined}
              onInput={(e) => onInput(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (composing(e)) return
                if (e.key === 'Escape') {
                  e.preventDefault()
                  close()
                } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  select(active() + (e.key === 'ArrowDown' ? 1 : -1))
                } else if (e.key === 'Enter') {
                  e.preventDefault()
                  open(hits()[active()])
                }
              }}
            />
          </div>
          <div class="search-dialog-list" id="search-dialog-results" role="listbox" ref={list}>
            <For each={hits()}>
              {(hit, i) => (
                <button
                  class="search-hit"
                  classList={{ active: i() === active() }}
                  type="button"
                  role="option"
                  id={`search-hit-${i()}`}
                  aria-selected={i() === active()}
                  onPointerMove={() => setActive(i())}
                  onClick={() => open(hit)}
                >
                  <span class="search-hit-head">
                    <span class="search-hit-title truncate">
                      <Show when={hit.kind === 'title'} fallback={hit.title || '新对话'}>
                        <Highlighted text={hit.snippet} ranges={hit.highlights} />
                      </Show>
                    </span>
                    <span class="search-hit-project truncate">{hit.workspace.name}</span>
                    <span class="search-hit-time">{fmtWhen(hit.at)}</span>
                  </span>
                  <Show when={hit.kind !== 'title'}>
                    <span class="search-hit-snippet">
                      <Highlighted text={hit.snippet} ranges={hit.highlights} />
                    </span>
                  </Show>
                </button>
              )}
            </For>
            <Show when={result()?.hits.length === 0 && !error()}>
              <div class="search-dialog-state">无结果</div>
            </Show>
            <Show when={error()}>{(m) => <div class="search-dialog-error">{m()}</div>}</Show>
          </div>
          <Show when={progress() !== null}>
            <div class="search-dialog-state">正在建立索引 {progress()}%</div>
          </Show>
        </div>
      </div>
    </>
  )
}
