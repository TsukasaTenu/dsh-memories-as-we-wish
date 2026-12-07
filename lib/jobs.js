/**
 * 采集器的一次执行。
 *
 * 原本想把每次真正干活的 tick 注册成 DSH 后台任务（`memory-collector`），
 * 配上默认图标与名字，让它在「后台任务」列表里可见。实测在 GUI 宿主里这条路
 * 走不通：
 *
 * - `ctx.get('jobs')` 能拿到注册表，但 `start()` 一律拒绝无主 job：
 *   `background jobs unavailable: no job controller serves this agent`；
 *   控制器挂在 per-agent preset 作用域，global 层是空的，插件无法自己挂一个。
 * - 就算注册成功，`ui-jobs` 的列表也是按会话头展示的，无主 job 没有位置。
 *
 * 所以这里只保留「直接执行 + 一个 AbortSignal」。不碰 `ctx.jobs`，不写
 * collector 相关 journal。等之后做插件面板时再评估展示方式（见 README）。
 */

/**
 * @param {any} ctx 插件上下文（未使用，保留签名，调用方无需改动）
 * @param {string} label 工作名，例如 `聚合回填`
 * @param {(signal: AbortSignal) => Promise<any>} fn 真正干活
 * @returns {Promise<any>} fn 的返回值；异常原样抛给调用方
 */
export async function runCollectorJob(ctx, label, fn) {
  void ctx
  void label
  return fn(new AbortController().signal)
}
