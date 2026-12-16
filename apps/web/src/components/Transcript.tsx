import type { JSX } from 'solid-js'
import {
  createComputed,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
} from 'solid-js'
import { delegationStatus } from '../lib/render-items.ts'
import { createHeld } from '../lib/resource.ts'
import {
  conversationRunClosed,
  isConversationRunning,
  pendingRewind,
  rewindTo,
  setPendingRewind,
  state,
  type TranscriptItem,
  transcript,
  viewOf,
} from '../lib/store/index.ts'
import { ConfirmDialog } from './ConfirmDialog.tsx'
import { ConversationIndex } from './ConversationIndex.tsx'
import { IconChevron } from './Icons.tsx'
import { NoticeCard } from './NoticeCard.tsx'
import { ConversationHistoryBoundary } from './transcript/ConversationHistoryBoundary.tsx'
import { createConversationScroll } from './transcript/conversation-scroll.ts'
import { LiveRunBar } from './transcript/status/LiveRunBar.tsx'
import { MainStream } from './transcript/stream-context.ts'
import { TranscriptRows } from './transcript/TranscriptRows.tsx'

/**
 * 一条会话的完整视口。主会话与右侧子会话只在宽度、留白与附加提示上不同；历史、
 * 正文、流式判定、滚动状态机与运行条都在此渲染，避免两处实现不一致。
 */
export function ConversationStream(props: {
  conversationId: string | null
  items: TranscriptItem[]
  live: () => boolean
  closed: () => boolean
  variant: 'main' | 'panel'
  leading?: JSX.Element
  trailing?: JSX.Element
}) {
  const follow = createConversationScroll(() => props.conversationId)
  const main = () => props.variant === 'main'
  /*
   * 换为另一条会话的正文后，第一帧完整渲染全部条目（`.settling` 取消 `content-visibility`），绘制之后恢复。
   * 不要去掉：新条目尚无记住的高度，按 80px 占位参与布局，底部跟随在同一帧内把视口移到底部，
   * 新露出的条目在这一帧被判为屏幕外而不绘制，正文整屏空白一帧（逐帧录制中每次切换都出现）。
   * 第二个 `requestAnimationFrame` 才移除：第一个在该帧渲染之前执行。
   */
  const [settling, setSettling] = createSignal(false)
  let settleFrame = 0
  createComputed(
    on(
      () => (props.items.length > 0 ? props.conversationId : null),
      (id) => {
        if (id === null) return
        setSettling(true)
        cancelAnimationFrame(settleFrame)
        settleFrame = requestAnimationFrame(() => {
          settleFrame = requestAnimationFrame(() => setSettling(false))
        })
      },
    ),
  )
  onCleanup(() => cancelAnimationFrame(settleFrame))
  /*
   * 主会话流的滚动条槽宽写在 `.main` 上，输入区按它内缩（`composer.css` 的 `.composer-wrap`），
   * 输入框与正文的外沿因此对齐。槽在两侧各一道（`scrollbar-gutter: stable both-edges`），
   * 宽度取决于引擎与系统，只能测量：滚动容器的外宽减去内容区宽度即两道槽之和。
   */
  onMount(() => {
    const scroller = follow.scroller()
    if (!main() || !scroller?.parentElement) return
    const gutter = (scroller.offsetWidth - scroller.clientWidth) / 2
    scroller.parentElement.style.setProperty('--transcript-gutter', `${gutter}px`)
  })
  const background = createMemo(() =>
    props.live() && props.closed() ? delegationStatus(props.items) : null,
  )
  // 撤回只对空闲的会话提供（`UserRow`）：确认框打开期间该会话开始执行时关闭确认框，服务端拒绝改写运行中的会话。
  createEffect(() => {
    if (main() && props.live()) setPendingRewind(null)
  })
  /** 撤回确认框的标题：写出该消息正文的开头，据此分辨是哪一条。只有附件的消息没有正文。 */
  const rewindTitle = () => {
    const id = pendingRewind()?.id
    const text = (props.items.find((item) => item.id === id)?.text ?? '')
      .trim()
      .replace(/\s+/g, ' ')
    if (!text) return '撤回到该消息？'
    return `撤回到「${text.length > 12 ? `${text.slice(0, 12)}…` : text}」？`
  }

  return (
    <>
      <div
        class="conversation-scroll"
        classList={{ transcript: main(), 'child-cv': !main() }}
        ref={follow.scrollerRef}
        onScroll={follow.onScroll}
      >
        <div
          class="conversation-stream-inner"
          classList={{
            'transcript-inner': main(),
            'child-cv-inner': !main(),
            settling: settling(),
          }}
          ref={follow.innerRef}
        >
          {props.leading}
          <Show when={props.conversationId}>
            {(id) => (
              <ConversationHistoryBoundary
                conversationId={id()}
                onLoadOlder={follow.loadOlderAnchored}
              />
            )}
          </Show>
          <MainStream.Provider value={main()}>
            <TranscriptRows
              items={props.items}
              live={props.live}
              generatingToolCall={() =>
                props.conversationId ? viewOf(props.conversationId).generatingToolCall : false
              }
            />
          </MainStream.Provider>
          {props.trailing}
          {/* 本轮用量显示在收尾条中，后台任务只显示节点进度。 */}
          <Show when={background()}>
            {(status) => <output class="delegation-status">{status()}</output>}
          </Show>
          <Show when={props.live() && !props.closed() && props.conversationId}>
            <LiveRunBar conversationId={props.conversationId!} />
          </Show>
        </div>
      </div>
      {/* 高度为 0 的定位层紧贴滚动容器的下沿，按钮浮在正文最后一屏之上，不随正文滚动，也不遮挡输入框。 */}
      <Show when={!follow.pinned() && props.items.length > 0}>
        <div class="scroll-bottom-anchor">
          <button
            type="button"
            class="scroll-bottom"
            aria-label="回到底部"
            data-tip="回到底部"
            onClick={() => follow.toBottom()}
          >
            <IconChevron dir="down" size={18} />
          </button>
        </div>
      </Show>
      {/* 索引按 `.main` 定位，与滚动容器并列，不随正文滚动。 */}
      <Show when={main()}>
        <ConversationIndex
          earlier={props.conversationId ? viewOf(props.conversationId).history.earlierTurns : []}
          items={props.items}
          scroller={follow.scroller}
          onJump={(id) => void follow.reveal(id)}
        />
        {/* 撤回的确认框位于滚动容器之外：各行带有 `content-visibility`，固定定位的浮层在行内以该行为包含块并被裁切。 */}
        {/* 文件工具修改过的文件可随撤回还原；命令对文件的修改没有记录，模型写入之后被改动过的文件不覆盖，这一句是边界声明（B7）。 */}
        <ConfirmDialog
          open={pendingRewind() !== null}
          title={rewindTitle()}
          message={
            pendingRewind()?.files
              ? '该消息及其后的全部内容将被删除，正文与附件放回输入框。命令行的修改与之后被改动过的文件不会还原。'
              : '该消息及其后的全部内容将被删除，正文与附件放回输入框；已写入的文件不会还原。'
          }
          confirmLabel="撤回对话"
          danger
          onConfirm={() => {
            const pending = pendingRewind()
            setPendingRewind(null)
            if (pending) void rewindTo(pending.id)
          }}
          alternate={
            pendingRewind()?.files
              ? {
                  label: `撤回对话并还原文件（${pendingRewind()?.files} 个文件）`,
                  onConfirm: () => {
                    const pending = pendingRewind()
                    setPendingRewind(null)
                    if (pending) void rewindTo(pending.id, true)
                  },
                }
              : undefined
          }
          onCancel={() => setPendingRewind(null)}
        />
      </Show>
    </>
  )
}

/**
 * 会话流。
 *
 * 读数条（`LiveRunBar`）是会话流的最后一项内容，随会话流一起滚动，向上滚动时移出视口，
 * 不固定在底边。它与输入框之间的固定间距由 `.transcript-inner` 的下内边距提供。
 * 内容增长时读数条保持可见，依靠共享的底部跟随实现，而不是 CSS 固定定位。
 */
export function Transcript() {
  /*
   * 切换会话时保留上一条会话的正文，新会话的首页历史读取完成后在同一次更新中替换，超过 `SLOW_MS` 时显示
   * 新会话的加载提示；正在显示的正文为空时没有内容可保留，立即切换。离开的会话视图随即被 `syncViews` 移除，
   * 保留的是切换前取得的正文数组本身。会话流中的其余内容（运行状态、错误）都按显示中的会话取值，
   * 不按 `state.activeConversation`。
   */
  const shown = createHeld(
    () => ({ id: state.activeConversation, items: transcript() }),
    (current) => {
      if (current.items.length === 0) return true
      const id = state.activeConversation
      if (!id) return false
      const v = viewOf(id)
      const loading = v.history.loading
      return (
        v.error !== null ||
        v.history.error !== null ||
        (loading !== 'initial' && loading !== 'unloaded')
      )
    },
  )
  const id = () => shown().id
  return (
    <ConversationStream
      conversationId={id()}
      items={shown().items}
      live={() => isConversationRunning(id())}
      closed={() => conversationRunClosed(id())}
      variant="main"
      trailing={
        <>
          {/*
           * 没有对应 run 收尾条的错误。
           *
           * 错误正文通常显示在读数条中（`run.finished` 时合并进该轮的条目），每条信息只显示一处。
           * 此处只显示其余情况：`run.error` 之后没有 `run.finished` 的错误，即未配置 key、
           * 档案解析失败、会话已有任务在运行、未找到项目目录。
           * 这些错误没有 run 行，不在此处显示就完全不可见。
           *
           * 不提供引导文案与重试按钮：正文已说明下一步操作
           * （`ai/src/errors.ts` 的分类文案按用户的下一步操作编写），
           * 再加一句即为重复；需要重新发送时使用输入框。
           */}
          <Show when={viewOf(id()).error}>
            {(e) => (
              <div class="error-card" role="alert">
                {e().message}
              </div>
            )}
          </Show>

          <NoticeCard />
        </>
      }
    />
  )
}
