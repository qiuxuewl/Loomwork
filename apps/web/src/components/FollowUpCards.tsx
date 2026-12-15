/** 输入框顶部的等待队列：每条排队消息一行，提供档位切换、修改与删除。 */

import type { FollowUp } from '@qywork/core'
import { For, Show } from 'solid-js'
import { Portal } from 'solid-js/web'
import { dropFollowUp, hasRun, state, steerFollowUp } from '../lib/store/index.ts'
import { AttachmentThumb } from './AttachmentThumb.tsx'
import { createConfirm } from './confirm-target.tsx'
import { IconPencil, IconTrash } from './Icons.tsx'

/**
 * 排队中的后续消息，显示为输入框顶部的队列栏；它与正文、附件共用同一个输入框外壳。
 *
 * 卡片上有三个可点击对象：
 *
 * - **档位按钮**：按钮文字表示点击后执行的动作，而不是该条消息当前的档位。
 *   排队中的消息显示「调整方向」，点击后注入当前一轮，文字随之变为「加入队列」，
 *   再次点击退回队列。会话空闲时没有可注入的运行轮次，文字为「发送」，点击后立即
 *   启动一轮。三种状态采用同一种读法。不要改为显示当前档位：那样同一个按钮上「发送」是
 *   动作、另两个词是状态，同一位置出现两种读法。
 *   档位由服务端在同一个同步块中裁决，此处只负责显示。
 * - **修改**：从队列删除原条目，把正文和附件放回输入框；修改后使用原发送入口。
 * - **删除**：经确认后删除，既不注入也不发送。正文只保存在队列中，删除后无法取回，因此不直接执行。
 *
 * **只列出用户本人的消息**（`origin` 缺失）。子 agent、工作流、后台命令与目标的回执是发给模型的输入，
 * 与会话流相同不显示（`render-items.ts`）。三个可点击对象都不适用于回执：修改会把程序生成的正文
 * 放回输入框作为用户的消息发送，删除后模型无法得知对应的任务已经结束。
 *
 * **单行，固定高度（B9）**：正文长短不一，若高度由内容决定，删除按钮的位置会随之移动。
 * 不做悬停卡片：卡片承载的信息这一行已经显示。
 */
export function FollowUpCards(props: {
  onEdit: (followUp: FollowUp) => void
  thumbProps: (path: string) => { localUrl?: string }
}) {
  const removal = createConfirm<FollowUp>({
    title: (f) => `删除排队中的消息「${followUpLabel(f, 12)}」？`,
    confirmLabel: '删除',
    run: (f) => dropFollowUp(f.id),
  })
  const own = () => state.followUps.filter((f) => !f.origin)
  return (
    <Show when={own().length > 0}>
      <div class="followup-cards">
        <For each={own()}>
          {(f) => (
            <div class="followup-card">
              <span class="followup-label">{f.steer ? '调整' : '队列'}</span>
              <Show when={(f.attachments?.length ?? 0) > 0}>
                <span class="followup-attachment-strip">
                  <For each={(f.attachments ?? []).slice(0, 3)}>
                    {(a) => (
                      <span class="followup-mini-attachment" data-tip={a.name}>
                        <AttachmentThumb
                          path={a.path}
                          name={a.name}
                          box={24}
                          {...props.thumbProps(a.path)}
                        />
                      </span>
                    )}
                  </For>
                  <Show when={(f.attachments?.length ?? 0) > 3}>
                    <span class="followup-attachment-more">
                      +{(f.attachments?.length ?? 0) - 3}
                    </span>
                  </Show>
                </span>
              </Show>
              <span
                class="followup-text truncate"
                data-tip={f.content || f.attachments?.map((a) => a.name).join('、')}
              >
                {followUpLabel(f)}
              </span>
              <div class="followup-actions">
                <button
                  class="followup-act"
                  type="button"
                  onClick={() => steerFollowUp(f.id, !f.steer)}
                >
                  {!hasRun() ? '发送' : f.steer ? '加入队列' : '调整方向'}
                </button>
                <button
                  class="followup-act icon"
                  type="button"
                  aria-label="修改"
                  data-tip="修改"
                  onClick={() => props.onEdit(f)}
                >
                  <IconPencil size={16} />
                </button>
                <button
                  class="followup-act icon danger"
                  type="button"
                  aria-label="删除"
                  data-tip="删除"
                  onClick={() => removal.ask(f)}
                >
                  <IconTrash size={16} />
                </button>
              </div>
            </div>
          )}
        </For>
        {/* 确认框挂到 body：面板放大时输入卡带有 transform，其中固定定位的浮层以输入卡为包含块，并随输入卡收起而隐藏。 */}
        <Portal>
          <removal.Dialog />
        </Portal>
      </div>
    </Show>
  )
}

/** 一条排队消息的显示文字：正文，没有正文时为附件名或附件数。给出 `max` 时超出的部分以省略号代替。 */
function followUpLabel(f: FollowUp, max?: number): string {
  const text =
    f.content.trim().replace(/\s+/g, ' ') ||
    (f.attachments?.length === 1
      ? (f.attachments[0]?.name ?? '')
      : `${f.attachments?.length ?? 0} 个附件`)
  return max !== undefined && text.length > max ? `${text.slice(0, max)}…` : text
}
