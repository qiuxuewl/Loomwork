/**
 * 左栏顶部的「搜索」入口与 Ctrl+K（macOS 为 ⌘K）。搜索框经 Portal 渲染到 body：左栏收起或作为抽屉隐藏时同样显示。
 *
 * 快捷键注册在窗口上，搜索框打开时再按一次关闭。其他控件已处理的按键（`defaultPrevented`，如远程浏览器页与终端转发的按键）不处理。
 */

import type { ConversationSearchHit } from '@qywork/core'
import { onCleanup, onMount, Show } from 'solid-js'
import { Portal } from 'solid-js/web'
import { explainApiError, openSearchHit, searchOpen, setSearchOpen } from '../../lib/store/index.ts'
import { IconSearch } from '../Icons.tsx'
import { SearchDialog } from './SearchDialog.tsx'

/** Ctrl+K / ⌘K，不带其他修饰键。 */
export function isSearchShortcut(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k'
}

export function SearchEntry(props: {
  /** 打开一条结果之后调用：窄屏下关闭左栏抽屉。 */
  onOpened?: () => void
  /** 打开结果失败（切换项目失败）时的提示，显示在左栏的提示区域。 */
  onError: (message: string) => void
}) {
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isSearchShortcut(e)) return
      e.preventDefault()
      setSearchOpen((open) => !open)
    }
    window.addEventListener('keydown', onKey)
    onCleanup(() => window.removeEventListener('keydown', onKey))
  })

  const open = (hit: ConversationSearchHit) => {
    props.onOpened?.()
    openSearchHit(hit).catch((e: unknown) =>
      props.onError(`无法打开会话：${explainApiError(e, '请求失败')}`),
    )
  }

  return (
    <>
      <button
        class="search-entry"
        type="button"
        aria-keyshortcuts="Control+K Meta+K"
        onClick={() => setSearchOpen(true)}
      >
        <IconSearch size={14} />
        搜索
      </button>
      <Show when={searchOpen()}>
        <Portal>
          <SearchDialog onOpen={open} />
        </Portal>
      </Show>
    </>
  )
}
