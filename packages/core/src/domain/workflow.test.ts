import { describe, expect, test } from 'bun:test'
import type { NodeState } from './model.ts'
import {
  CHECKPOINT_LABEL,
  foldWorkflow,
  parseSubagentTarget,
  parseWorkflowCall,
  type WorkflowCallRecord,
  type WorkflowTransition,
  workflowGroupId,
  workflowTransitionOf,
} from './workflow.ts'

const outcome = (data: WorkflowTransition) => ({
  status: 'success' as const,
  executed: true,
  message: 'ok',
  data: data as unknown as Record<string, unknown>,
})

describe('workflow 调用判别', () => {
  test('子 agent 节点的种类由填写的字段决定；同时填写两种目标时报错', () => {
    const got = parseWorkflowCall({
      goal: '做完',
      nodes: [
        { id: 'a', name: '查资料', task: '查' },
        { id: 'b', role: 'reviewer', task: '审' },
        { id: 'c', cli: 'codex', name: '改稿', task: '改' },
        { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['a', 'b', 'c'] },
      ],
    })
    if (!got.ok || got.call.kind !== 'start') throw new Error('应解析为首次派发')
    expect(got.call.nodes.map((n) => (n.kind === 'subagent' ? n.target : n.kind))).toEqual([
      { kind: 'temp', name: '查资料' },
      { kind: 'role', role: 'reviewer' },
      { kind: 'cli', cli: 'codex', name: '改稿' },
      'checkpoint',
    ])
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [{ id: 'a', role: 'reviewer', cli: 'codex', task: '审' }],
      }),
    ).toEqual({
      ok: false,
      error: '节点 a：subagent、role、cli 只能填写一个，当前填写了 role、cli',
    })
  })

  test('strict wire 的 null 仍判定为首次派发', () => {
    const got = parseWorkflowCall({
      goal: '做完',
      nodes: [
        {
          id: 'a',
          name: 'a',
          task: '先做',
          subagent: null,
          needs: null,
          passInput: true,
          provider: null,
          model: null,
        },
        {
          id: 'review',
          kind: 'checkpoint',
          label: '当前会话审查',
          needs: ['a'],
          name: null,
          task: null,
          // 实测 OpenAI strict 参数补全可能为 checkpoint 填入默认值 true；该字段对检查点没有含义。
          passInput: true,
          provider: null,
          model: null,
        },
      ],
      workflowId: null,
      checkpointId: null,
      decision: null,
      note: null,
      revisions: null,
    })
    expect(got).toEqual({
      ok: true,
      call: {
        kind: 'start',
        goal: '做完',
        nodes: [
          { id: 'a', kind: 'subagent', target: { kind: 'temp', name: 'a' }, task: '先做' },
          { id: 'review', kind: 'checkpoint', label: '当前会话审查', needs: ['a'] },
        ],
      },
    })
  })

  // 原始失败形状：工具说明中 label 只是显示名称，模型未填写时整张图被拒绝。
  test('检查点未填写 label 时使用默认显示名称，整张图照常解析', () => {
    const got = parseWorkflowCall({
      goal: '做完',
      nodes: [
        { id: 'a', name: 'a', task: '先做' },
        { id: 'review', kind: 'checkpoint', needs: ['a'] },
      ],
    })
    expect(got.ok && got.call.kind === 'start' && got.call.nodes[1]).toEqual({
      id: 'review',
      kind: 'checkpoint',
      label: CHECKPOINT_LABEL,
      needs: ['a'],
    })
  })

  /**
   * 原始失败形状：三个并行节点之后没有检查点，整张图以「节点 images 后面没有检查点，无法验收」被拒绝，
   * 界面留下一张失败卡片，模型须重新提交同一张图。
   */
  test('最后一批子 agent 节点之后没有检查点时，在末尾补入一个依赖这些节点的检查点', () => {
    const got = parseWorkflowCall({
      goal: '做完',
      nodes: [
        { id: 'images', name: 'images', task: '处理图片' },
        { id: 'docs', name: 'docs', task: '处理文档' },
        { id: 'video', name: 'video', task: '处理视频' },
      ],
    })
    const added = {
      id: 'review',
      kind: 'checkpoint' as const,
      label: CHECKPOINT_LABEL,
      needs: ['images', 'docs', 'video'],
    }
    expect(got.ok && got.addedCheckpoint).toEqual(added)
    expect(got.ok && got.call.kind === 'start' && got.call.nodes.at(-1)).toEqual(added)
    expect(got.ok && got.call.kind === 'start' && got.call.nodes).toHaveLength(4)
  })

  test('补入的检查点只依赖末端节点，位于已有检查点的下游；id 被占用时取带序号的名称', () => {
    const got = parseWorkflowCall({
      goal: '做完',
      nodes: [
        { id: 'review', name: 'a', task: '第一批' },
        { id: 'cp', kind: 'checkpoint', needs: ['review'] },
        { id: 'b', name: 'b', task: '第二批', needs: ['cp'] },
        { id: 'c', name: 'c', task: '第二批的后续', needs: ['b'] },
      ],
    })
    // b 经 c 到达检查点，补入的检查点只依赖 c；`review` 已是节点 id。
    expect(got.ok && got.addedCheckpoint).toEqual({
      id: 'review-2',
      kind: 'checkpoint',
      label: CHECKPOINT_LABEL,
      needs: ['c'],
    })
  })

  test('每个子 agent 节点之后都已有检查点时不补入，两次解析同一份参数的结果相同', () => {
    const complete = {
      goal: '做完',
      nodes: [
        { id: 'a', name: 'a', task: '先做' },
        { id: 'cp', kind: 'checkpoint', needs: ['a'] },
      ],
    }
    const got = parseWorkflowCall(complete)
    expect(got.ok && got.addedCheckpoint).toBeUndefined()
    expect(got.ok && got.call.kind === 'start' && got.call.nodes).toHaveLength(2)
    // 账本中的图由同一份参数重新解析，补入的检查点必须相同。
    const missing = { goal: '做完', nodes: [{ id: 'a', name: 'a', task: '先做' }] }
    expect(parseWorkflowCall(missing)).toEqual(parseWorkflowCall(missing))
  })

  test('兼容端把可空字段写为 "null" 时仍按首次派发解析', () => {
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [
          {
            id: 'a',
            task: '先做',
            needs: '[]',
            name: 'a',
            role: 'null',
            subagent: 'null',
          },
          { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
        ],
        workflowId: 'null',
        checkpointId: 'null',
        decision: 'null',
        note: 'null',
        revisions: 'null',
      }),
    ).toEqual({
      ok: true,
      call: {
        kind: 'start',
        goal: '做完',
        nodes: [
          { id: 'a', kind: 'subagent', target: { kind: 'temp', name: 'a' }, task: '先做' },
          { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
        ],
      },
    })
  })

  test('strict 兼容端给非当前分支的结构字段补充空数组时按省略处理', () => {
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [{ id: 'a', name: 'a', task: '先做' }],
        workflowId: null,
        checkpointId: null,
        decision: null,
        revisions: [],
      }),
    ).toMatchObject({ ok: true, call: { kind: 'start' } })

    expect(
      parseWorkflowCall({
        goal: '',
        nodes: [],
        workflowId: 'wf',
        checkpointId: 'cp',
        decision: 'approve',
        revisions: [],
      }),
    ).toMatchObject({ ok: true, call: { kind: 'review', decision: 'approve' } })
  })

  test('兼容端把 nodes 与 revisions 再次 JSON 编码时只在结构化入口解码一层', () => {
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: JSON.stringify([
          { id: 'a', name: 'a', task: '先做' },
          { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
        ]),
        workflowId: '',
        checkpointId: '',
        decision: '',
        revisions: '',
      }),
    ).toMatchObject({ ok: true, call: { kind: 'start', nodes: [{ id: 'a' }, { id: 'cp' }] } })

    expect(
      parseWorkflowCall({
        workflowId: 'wf',
        checkpointId: 'cp',
        decision: 'revise',
        revisions: JSON.stringify([{ nodeId: 'a', instruction: '重做' }]),
        goal: 'null',
        nodes: 'null',
      }),
    ).toMatchObject({
      ok: true,
      call: { kind: 'review', decision: 'revise', revisions: [{ nodeId: 'a' }] },
    })
  })

  /** 账本中已落盘的首次派发参数可能带有 maxConcurrent：解析忽略该键，这些图仍能折叠。 */
  test('首次派发参数中带有 maxConcurrent 时照常解析', () => {
    const parsed = parseWorkflowCall({
      goal: '做完',
      nodes: [{ id: 'a', name: 'a', task: '先做' }],
      maxConcurrent: 3,
    })
    expect(parsed).toMatchObject({ ok: true, call: { kind: 'start', goal: '做完' } })
    expect(parsed.ok && parsed.call).not.toHaveProperty('maxConcurrent')
  })

  test('损坏的结构字符串仍由原有校验拒绝', () => {
    expect(parseWorkflowCall({ goal: '做完', nodes: '[{"id":' })).toEqual({
      ok: false,
      error: '图中没有任何节点',
    })
  })

  test('agent 节点把 provider 与 model 分列保留，provider 不允许单独出现', () => {
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [
          {
            id: 'a',
            name: 'a',
            task: '先做',
            provider: '官方/兼容',
            model: 'anthropic/claude-opus-5',
          },
          { id: 'cp', kind: 'checkpoint', needs: ['a'] },
        ],
      }),
    ).toMatchObject({
      ok: true,
      call: {
        nodes: [{ provider: '官方/兼容', model: 'anthropic/claude-opus-5' }, { id: 'cp' }],
      },
    })
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [{ id: 'a', name: 'a', task: '先做', provider: '官方' }],
      }),
    ).toEqual({ ok: false, error: '节点 a 指定 provider 时必须同时指定 model' })
  })

  test('agent 节点保留思考档位，档位不在词表中时拒绝，检查点不接受该字段', () => {
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [
          { id: 'a', name: 'a', task: '先做', effort: 'xhigh' },
          { id: 'cp', kind: 'checkpoint', needs: ['a'] },
        ],
      }),
    ).toMatchObject({ ok: true, call: { nodes: [{ effort: 'xhigh' }, { id: 'cp' }] } })
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [{ id: 'a', name: 'a', task: '先做', effort: 'ultra' }],
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('节点 a 的 effort') })
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [
          { id: 'a', name: 'a', task: '先做' },
          { id: 'cp', kind: 'checkpoint', label: '验收', needs: ['a'], effort: 'high' },
        ],
      }),
    ).toEqual({ ok: false, error: '检查点 cp 不能填写 effort' })
  })

  /** `subagent` 工具与图节点经同一个 `parseSubagentTarget` 解析 isolation，只随新建的目标保留。 */
  test('新建的目标保留 isolation；指向已有子 agent、检查点与词表之外的取值均拒绝', () => {
    expect(parseSubagentTarget({ name: '甲', isolation: 'worktree' })).toEqual({
      ok: true,
      target: { kind: 'temp', name: '甲', isolation: 'worktree' },
    })
    expect(parseSubagentTarget({ role: 'coder', isolation: 'worktree' })).toEqual({
      ok: true,
      target: { kind: 'role', role: 'coder', isolation: 'worktree' },
    })
    expect(parseSubagentTarget({ cli: 'codex', isolation: 'worktree' })).toEqual({
      ok: true,
      target: { kind: 'cli', cli: 'codex', isolation: 'worktree' },
    })
    // strict wire 为未填写的字段补全 null：按未填写处理，不拒绝。
    expect(parseSubagentTarget({ name: '甲', isolation: null })).toEqual({
      ok: true,
      target: { kind: 'temp', name: '甲' },
    })
    expect(parseSubagentTarget({ subagent: 'cv_1', isolation: 'worktree' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('不能填写 isolation'),
    })
    expect(parseSubagentTarget({ name: '甲', isolation: 'copy' })).toEqual({
      ok: false,
      error: 'isolation 只能填写 worktree，当前为 copy',
    })
    const graph = parseWorkflowCall({
      goal: '做完',
      nodes: [
        { id: 'a', name: '甲', task: '改', isolation: 'worktree' },
        { id: 'b', name: '乙', task: '改', isolation: 'worktree' },
        { id: 'cp', kind: 'checkpoint', needs: ['a', 'b'], isolation: null },
      ],
    })
    if (!graph.ok || graph.call.kind !== 'start') throw new Error('应解析为首次派发')
    expect(graph.call.nodes.map((n) => (n.kind === 'subagent' ? n.target : n.kind))).toEqual([
      { kind: 'temp', name: '甲', isolation: 'worktree' },
      { kind: 'temp', name: '乙', isolation: 'worktree' },
      'checkpoint',
    ])
    expect(
      parseWorkflowCall({
        goal: '做完',
        nodes: [
          { id: 'a', name: '甲', task: '改' },
          { id: 'cp', kind: 'checkpoint', needs: ['a'], isolation: 'worktree' },
        ],
      }),
    ).toEqual({ ok: false, error: '检查点 cp 不能填写 isolation' })
  })

  test('approve 与 revise 的字段互斥', () => {
    expect(
      parseWorkflowCall({
        workflowId: 's1',
        checkpointId: 'cp',
        decision: 'approve',
        revisions: null,
        goal: null,
        nodes: null,
      }),
    ).toMatchObject({ ok: true, call: { kind: 'review', decision: 'approve' } })
    expect(
      parseWorkflowCall({
        workflowId: 's1',
        checkpointId: 'cp',
        decision: 'revise',
        revisions: [],
        goal: null,
        nodes: null,
      }),
    ).toEqual({ ok: false, error: 'revise 必须至少填写一条 revisions' })
  })
})

const cell = (input: {
  label: string
  phase?: NodeState['phase']
  output?: string
  error?: string
  subagentId?: string
}): NodeState => ({
  phase: input.phase ?? 'done',
  label: input.label,
  durationMs: 1,
  ...(input.output ? { output: input.output } : {}),
  ...(input.error ? { error: input.error } : {}),
  ...(input.subagentId ? { subagentId: input.subagentId as never } : {}),
})

describe('workflow 投影', () => {
  /** 回执只有一个来源：节点的终态。转移中只记录派发了哪些节点、批准了什么。 */
  test('回执由节点状态折叠得出，批准把上游产出固定写入 approvals', () => {
    const records: WorkflowCallRecord[] = [
      {
        stepId: 'wf1',
        args: {
          goal: '做完',
          nodes: [
            { id: 'a', name: 'a', task: '做 A' },
            { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
          ],
        },
        status: 'success',
        outcome: outcome({ workflowId: 'wf1', dispatched: ['a'] }),
        nodes: { a: cell({ label: 'A', output: '错' }) },
      },
      {
        stepId: 'wf2',
        args: {
          workflowId: 'wf1',
          checkpointId: 'cp',
          decision: 'revise',
          note: '改正',
          revisions: [{ nodeId: 'a', instruction: '改正' }],
        },
        status: 'success',
        outcome: outcome({
          workflowId: 'wf1',
          dispatched: ['a'],
          review: { checkpointId: 'cp', decision: 'revise', note: '改正' },
        }),
        nodes: { a: cell({ label: 'A', output: '对' }) },
      },
      {
        stepId: 'wf3',
        args: { workflowId: 'wf1', checkpointId: 'cp', decision: 'approve', note: '通过' },
        status: 'success',
        outcome: outcome({
          workflowId: 'wf1',
          dispatched: [],
          review: { checkpointId: 'cp', decision: 'approve', note: '通过' },
        }),
        nodes: {},
      },
    ]
    const folded = foldWorkflow(records, 'wf1')
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    expect(folded.projection.phase).toBe('completed')
    expect(folded.projection.results.a?.output).toBe('对')
    expect(folded.projection.approvals.cp).toContain('通过')
    expect(folded.projection.approvals.cp).toContain('对')
  })

  /** 派生的 phase：上游全部为终态且未批准时，该检查点即当前待审查的检查点。 */
  test('上游全部终态、检查点未批准时投影为待审查', () => {
    const folded = foldWorkflow(
      [
        {
          stepId: 'wf',
          args: {
            goal: '目标',
            nodes: [
              { id: 'a', name: 'a', task: '做' },
              { id: 'b', name: 'b', task: '也做' },
              { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a', 'b'] },
            ],
          },
          status: 'success',
          outcome: outcome({ workflowId: 'wf', dispatched: ['a', 'b'] }),
          nodes: {
            a: cell({ label: 'a', output: '甲' }),
            b: cell({ label: 'b', phase: 'failed', error: '连不上' }),
          },
        },
      ],
      'wf',
    )
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    expect(folded.projection.phase).toBe('waiting_review')
    expect(folded.projection.checkpointId).toBe('cp')
    expect(folded.projection.results.b).toMatchObject({ status: 'failed', error: '连不上' })
  })

  /** 仍有节点运行时不视为到达检查点：该节点没有终态，因此没有回执。 */
  test('有节点仍在运行时投影为执行中', () => {
    const folded = foldWorkflow(
      [
        {
          stepId: 'wf',
          args: {
            goal: '目标',
            nodes: [
              { id: 'a', name: 'a', task: '做' },
              { id: 'b', name: 'b', task: '也做' },
              { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a', 'b'] },
            ],
          },
          status: 'success',
          outcome: outcome({ workflowId: 'wf', dispatched: ['a', 'b'] }),
          nodes: { a: cell({ label: 'a', output: '甲' }), b: { phase: 'working', label: 'b' } },
        },
      ],
      'wf',
    )
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    expect(folded.projection.phase).toBe('running')
    expect(folded.projection.checkpointId).toBeUndefined()
    expect(folded.projection.results.b).toBeUndefined()
  })

  /**
   * 编排器与投影共用 `revisionClosure`，因此本测试锁定两侧的同一行为：批准之后 revise
   * 仍然有效，且该检查点的批准被撤销。若无法撤销，卡片上会显示「已通过」而服务端正在重新执行。
   */
  test('对已批准的检查点 revise：撤销批准、只作废选中节点', () => {
    const nodes = [
      { id: 'build-glm', name: 'build-glm', task: '做 glm 版' },
      { id: 'build-qwen', name: 'build-qwen', task: '做 qwen 版' },
      {
        id: 'audit-builds',
        kind: 'checkpoint',
        label: '主会话验收',
        needs: ['build-glm', 'build-qwen'],
      },
    ]
    const records: WorkflowCallRecord[] = [
      {
        stepId: 'wf',
        args: { goal: '四个模型各做一版', nodes },
        status: 'success',
        outcome: outcome({ workflowId: 'wf', dispatched: ['build-glm', 'build-qwen'] }),
        nodes: {
          'build-glm': cell({ label: 'build-glm', output: 'glm 初稿', subagentId: 'cv_glm' }),
          'build-qwen': cell({ label: 'build-qwen', output: 'qwen 初稿', subagentId: 'cv_qwen' }),
        },
      },
      {
        stepId: 'approve',
        args: {
          workflowId: 'wf',
          checkpointId: 'audit-builds',
          decision: 'approve',
          note: '均已产生代码，现批准',
        },
        status: 'success',
        outcome: outcome({
          workflowId: 'wf',
          dispatched: [],
          review: {
            checkpointId: 'audit-builds',
            decision: 'approve',
            note: '均已产生代码，现批准',
          },
        }),
      },
      {
        stepId: 'revise',
        args: {
          workflowId: 'wf',
          checkpointId: 'audit-builds',
          decision: 'revise',
          note: '继续优化 qwen 版',
          revisions: [{ nodeId: 'build-qwen', instruction: '按 bug 列表继续改' }],
        },
        status: 'running',
      },
    ]
    const folded = foldWorkflow(records, 'wf')
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    expect(folded.projection.approvals['audit-builds']).toBeUndefined()
    expect(folded.projection.results['build-qwen']).toBeUndefined()
    // 未被选中的节点结果保留：它不需要重新执行，检查点等待它的回执。
    expect(folded.projection.results['build-glm']?.output).toBe('glm 初稿')
    // 作废的节点保留子 agent id：续发是向原子 agent 继续发送，而不是新建一个子 agent。
    expect(folded.projection.states['build-qwen']).toMatchObject({
      phase: 'waiting',
      subagentId: 'cv_qwen',
    })
  })

  /**
   * 首次派发被进程退出截断时投影必须为 failed。停留在 running 时 review 只会收到
   * 「当前不是待审查状态（running）」，图上的加载状态也不会结束。
   */
  test('首次派发没有 transition 且已落失败终态时投影为 failed', () => {
    const folded = foldWorkflow(
      [
        {
          stepId: 'wf',
          args: {
            goal: '目标',
            nodes: [
              { id: 'a', name: 'a', task: '做' },
              { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
            ],
          },
          status: 'failure',
        },
      ],
      'wf',
    )
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    expect(folded.projection.phase).toBe('failed')
  })

  test('被中断的节点折叠出「调用中断」回执，revise 才能找到要续接的会话', () => {
    const folded = foldWorkflow(
      [
        {
          stepId: 'wf',
          args: {
            goal: '目标',
            nodes: [
              { id: 'a', name: 'a', task: '做' },
              { id: 'b', name: 'b', task: '也做' },
              { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a', 'b'] },
            ],
          },
          status: 'success',
          outcome: outcome({ workflowId: 'wf', dispatched: ['a', 'b'] }),
          nodes: {
            a: { phase: 'interrupted', label: 'a', subagentId: 'cv_a' as never },
            b: { phase: 'interrupted', label: 'b', subagentId: 'cv_b' as never },
          },
        },
      ],
      'wf',
    )
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    // 中断也是终态：检查点因此仍可到达，图不会停滞在没有出口的状态。
    expect(folded.projection.phase).toBe('waiting_review')
    expect(folded.projection.results.a).toMatchObject({
      status: 'failed',
      error: '调用中断',
      subagentId: 'cv_a',
    })
    expect(folded.projection.results.b).toMatchObject({
      status: 'failed',
      error: '调用中断',
      subagentId: 'cv_b',
    })
  })

  /**
   * 派发后立即返回，之后任一节点执行完毕的回调随时会重建投影，而此时批准调用可能尚未落终态。
   * 不计入该调用时，同一检查点会被再次判定为就绪，回执发送两次。
   */
  test('仍在执行的批准同样计入', () => {
    const folded = foldWorkflow(
      [
        {
          stepId: 'wf',
          args: {
            goal: '目标',
            nodes: [
              { id: 'a', name: 'a', task: '做' },
              { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
              { id: 'b', name: 'b', task: '再做', needs: ['cp'] },
              { id: 'cp2', kind: 'checkpoint', label: '再审查', needs: ['b'] },
            ],
          },
          status: 'success',
          outcome: outcome({ workflowId: 'wf', dispatched: ['a'] }),
          nodes: { a: cell({ label: 'a', output: '甲' }) },
        },
        {
          stepId: 'approve',
          args: { workflowId: 'wf', checkpointId: 'cp', decision: 'approve', note: '通过' },
          status: 'running',
          nodes: { b: { phase: 'working', label: 'b' } },
        },
      ],
      'wf',
    )
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    expect(folded.projection.approvals.cp).toContain('通过')
    expect(folded.projection.phase).toBe('running')
    expect(folded.projection.checkpointId).toBeUndefined()
  })

  test('运行中的续接调用立即按 args.workflowId 归入首次调用', () => {
    expect(workflowGroupId({ stepId: 'current', args: { workflowId: 'anchor' } })).toBe('anchor')
  })

  test('revise 开始时即令选中节点与本批下游失效，不显示旧回执', () => {
    const records: WorkflowCallRecord[] = [
      {
        stepId: 'wf',
        args: {
          goal: '目标',
          nodes: [
            { id: 'a', name: 'a', task: '研究' },
            { id: 'b', name: 'b', task: '复核', needs: ['a'] },
            { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['b'] },
          ],
        },
        status: 'success',
        outcome: outcome({ workflowId: 'wf', dispatched: ['a'] }),
        nodes: {
          a: cell({ label: 'A', output: '旧 A' }),
          b: cell({ label: 'B', output: '旧 B' }),
        },
      },
      {
        stepId: 'review',
        args: {
          workflowId: 'wf',
          checkpointId: 'cp',
          decision: 'revise',
          note: '返工',
          revisions: [{ nodeId: 'a', instruction: '补证据' }],
        },
        status: 'running',
      },
    ]
    const folded = foldWorkflow(records, 'wf')
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    expect(folded.projection.phase).toBe('running')
    expect(folded.projection.results.a).toBeUndefined()
    expect(folded.projection.results.b).toBeUndefined()
  })

  /** revise 调用自身派发的节点不能被同一调用作废，否则重新派发的内容将立即丢失。 */
  test('revise 调用写入的节点状态覆盖作废结果', () => {
    const records: WorkflowCallRecord[] = [
      {
        stepId: 'wf',
        args: {
          goal: '目标',
          nodes: [
            { id: 'a', name: 'a', task: '研究' },
            { id: 'cp', kind: 'checkpoint', label: '审查', needs: ['a'] },
          ],
        },
        status: 'success',
        outcome: outcome({ workflowId: 'wf', dispatched: ['a'] }),
        nodes: { a: cell({ label: 'A', output: '旧 A', subagentId: 'cv_a' }) },
      },
      {
        stepId: 'review',
        args: {
          workflowId: 'wf',
          checkpointId: 'cp',
          decision: 'revise',
          note: '返工',
          revisions: [{ nodeId: 'a', instruction: '补证据' }],
        },
        status: 'running',
        nodes: { a: { phase: 'working', label: 'A', subagentId: 'cv_a' as never } },
      },
    ]
    const folded = foldWorkflow(records, 'wf')
    expect(folded.ok).toBe(true)
    if (!folded.ok) return
    expect(folded.projection.states.a?.phase).toBe('working')
    expect(folded.projection.phase).toBe('running')
  })
})

describe('转移只记录本次调用执行的操作', () => {
  test('只提供 workflowId 无效：审查动作必须指定检查点', () => {
    const got = parseWorkflowCall({ workflowId: 'wf' })
    expect(got.ok).toBe(false)
    if (!got.ok) expect(got.error).toBe('审查动作必须填写 workflowId 和 checkpointId')
  })

  test('已派发的节点原样读取', () => {
    const transition = workflowTransitionOf(outcome({ workflowId: 'wf', dispatched: ['a', 'c'] }))
    expect(transition).toEqual({ workflowId: 'wf', dispatched: ['a', 'c'] })
  })

  test('没有 dispatched 的结果不是转移', () => {
    expect(
      workflowTransitionOf({
        status: 'success',
        executed: true,
        message: 'ok',
        data: { workflowId: 'wf' },
      }),
    ).toBeNull()
  })
})
