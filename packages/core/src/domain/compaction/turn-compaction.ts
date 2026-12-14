/**
 * 按执行轮数自动压缩的轮数：按接口设置（配置中接口的 `turnCompactionEvery`）。发往该接口的请求中的模型回复数
 * （assistant 消息数）达到该值时，在请求发出或工具执行之前压缩，与上下文占用无关：接口的轮数上限按请求中的回复数计。
 * 接口没有设置该值时不按轮数压缩。
 *
 * 一轮指模型的一次回复，即一次完成的请求；一条用户消息通常引发多轮。按比例的触发（`compact-percent.ts`）
 * 在回复数未满时照常生效；两者同时满足时按轮数触发。
 *
 * 设置页的滑块范围、配置校验与运行侧的解析都取自本文件。不要在别处另写范围：两处分别定义时，
 * 设置页可以保存一个运行侧拒绝的值。
 */

/**
 * 设置页为一个接口开启时填入的轮数。2026-12-07 一份本机账本中，顶层会话第 100 次请求时占用的中位数约为
 * 24.5 万 token，约为 1M 档默认触发线（40 万）的六成。
 */
export const TURN_COMPACTION_EVERY_DEFAULT = 100

/** 可选的最小轮数。 */
export const TURN_COMPACTION_EVERY_MIN = 20

/** 可选的最大轮数。 */
export const TURN_COMPACTION_EVERY_MAX = 500

/** 可选轮数的步长。 */
export const TURN_COMPACTION_EVERY_STEP = 10

/** 轮数是否可选：整数、步长的倍数、在范围内。 */
export function isTurnCompactionEvery(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value % TURN_COMPACTION_EVERY_STEP === 0 &&
    value >= TURN_COMPACTION_EVERY_MIN &&
    value <= TURN_COMPACTION_EVERY_MAX
  )
}

/** 接口的 `turnCompactionEvery` 的问题清单。空数组表示合法；缺省（undefined）合法，表示该接口不按轮数压缩。 */
export function turnCompactionEveryProblems(value: unknown): string[] {
  if (value === undefined) return []
  if (!isTurnCompactionEvery(value)) {
    return [
      `turnCompactionEvery 必须是 ${TURN_COMPACTION_EVERY_MIN} 至 ${TURN_COMPACTION_EVERY_MAX} 之间 ${TURN_COMPACTION_EVERY_STEP} 的倍数的整数，当前为 ${JSON.stringify(value)}`,
    ]
  }
  return []
}
