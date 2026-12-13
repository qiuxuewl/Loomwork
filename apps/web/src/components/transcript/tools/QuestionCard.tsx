import {
  answerProblem,
  parseQuestions,
  type QuestionAnswer,
  type QuestionResult,
  type UserQuestion,
} from '@qywork/core'
import { createSignal, For, Show } from 'solid-js'
import { createStore } from 'solid-js/store'
import { statusWord } from '../../../lib/step-view.ts'
import { answerQuestion, questionAnchor, type TranscriptItem } from '../../../lib/store/index.ts'
import { GenericToolCard } from './GenericToolCard.tsx'

/**
 * `ask_user`：模型提出的问题。执行中可作答（选项、文字、提交），结束后只读，标出用户的选择或回复。
 *
 * 问题取自调用参数，回答取自结果的 `data`（`QuestionResult`），刷新后由历史页的同一条 step 重建。
 * 参数不合法时工具不提问，使用通用卡片显示失败原因：参数的判定与工具同一个 `parseQuestions`。
 */
export function QuestionCard(props: { item: TranscriptItem }) {
  const parsed = () => {
    const p = parseQuestions(props.item.args ?? {})
    return p.ok ? p.questions : null
  }
  return (
    <Show when={parsed()} fallback={<GenericToolCard item={props.item} />}>
      {(questions) => (
        <div
          id={questionAnchor(props.item.id)}
          class="question-card"
          classList={{ pending: props.item.status === 'running' }}
        >
          <Show
            when={props.item.status === 'running'}
            fallback={<QuestionRecord item={props.item} questions={questions()} />}
          >
            <QuestionForm stepId={props.item.id} questions={questions()} />
          </Show>
        </div>
      )}
    </Show>
  )
}

/** 可作答的问题：单选再次点击取消，多选逐项切换；文字可单独作答，也可附在所选项之后。 */
function QuestionForm(props: { stepId: string; questions: UserQuestion[] }) {
  const [answers, setAnswers] = createStore<QuestionAnswer[]>(
    props.questions.map(() => ({ selected: [], text: '' })),
  )
  // 已发出回答：等待 `tool.finished` 把卡片转为只读，期间不重复提交。
  const [sent, setSent] = createSignal(false)
  const toggle = (i: number, j: number, multi: boolean) => {
    const selected = answers[i]!.selected
    const next = selected.includes(j)
      ? selected.filter((n) => n !== j)
      : multi
        ? [...selected, j].sort((a, b) => a - b)
        : [j]
    setAnswers(i, 'selected', next)
  }
  const ready = () => !sent() && answerProblem(props.questions, answers) === null
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        // 按值取出再发送：store 的代理对象不能直接序列化为指令。
        const plain = answers.map((a) => ({
          selected: [...a.selected],
          ...(a.text?.trim() ? { text: a.text.trim() } : {}),
        }))
        if (ready() && answerQuestion(props.stepId, plain)) setSent(true)
      }}
    >
      <For each={props.questions}>
        {(q, i) => (
          <fieldset class="question">
            <legend class="question-title">{q.question}</legend>
            <div class="question-options">
              <For each={q.options}>
                {(o, j) => (
                  <button
                    type="button"
                    class="question-option"
                    aria-pressed={answers[i()]!.selected.includes(j())}
                    disabled={sent()}
                    onClick={() => toggle(i(), j(), q.multiSelect)}
                  >
                    <span class="question-option-label">{o.label}</span>
                    <Show when={o.description}>
                      <span class="question-option-desc">{o.description}</span>
                    </Show>
                  </button>
                )}
              </For>
            </div>
            <input
              class="question-text"
              type="text"
              placeholder="其他回答"
              value={answers[i()]!.text ?? ''}
              disabled={sent()}
              onInput={(e) => setAnswers(i(), 'text', e.currentTarget.value)}
            />
          </fieldset>
        )}
      </For>
      <div class="question-actions">
        <button type="submit" class="question-submit" disabled={!ready()}>
          提交
        </button>
      </div>
    </form>
  )
}

/** 已结束的问题：标出用户的选择与文字；在输入框中回复的显示回复正文；未作答而结束的显示状态。 */
function QuestionRecord(props: { item: TranscriptItem; questions: UserQuestion[] }) {
  const result = () => {
    const data = props.item.status === 'success' ? props.item.outcome?.data : undefined
    return (data ?? null) as QuestionResult | null
  }
  const answerOf = (i: number) => {
    const r = result()
    return r && 'answers' in r ? r.answers[i] : undefined
  }
  const reply = () => {
    const r = result()
    return r && 'message' in r ? r.message : null
  }
  return (
    <>
      <For each={props.questions}>
        {(q, i) => (
          <div class="question">
            <div class="question-title">{q.question}</div>
            <div class="question-options">
              <For each={q.options}>
                {(o) => (
                  <span
                    class="question-option"
                    classList={{ chosen: answerOf(i())?.selected.includes(o.label) ?? false }}
                  >
                    <span class="question-option-label">{o.label}</span>
                    <Show when={o.description}>
                      <span class="question-option-desc">{o.description}</span>
                    </Show>
                  </span>
                )}
              </For>
            </div>
            <Show when={answerOf(i())?.text}>
              {(text) => <div class="question-reply">{text()}</div>}
            </Show>
          </div>
        )}
      </For>
      <Show when={reply()}>{(text) => <div class="question-reply">{text()}</div>}</Show>
      {/* 提问没有外部副作用，执行期间被中断时只按中断显示，不显示「结果不明」。 */}
      <Show when={props.item.status === 'failure'}>
        <div class="question-state">
          {statusWord('failure', { errorKind: props.item.outcome?.errorKind ?? '' })}
        </div>
      </Show>
    </>
  )
}
