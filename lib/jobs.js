/**
 * DSH 后台任务包装：把一次「真正干活」注册成 memory-collector。
 *
 * 设计约束：
 * - 所有闸门（空闲、内存、最小积压……）都在外面判断；这里只负责把已经决定要做的
 *   这一次执行挂到 DSH 后台任务列表上。
 * - 没有 job 控制器时直接执行，保持测试/旧宿主可用。
 * - done 必须永远 resolve；取消后不能等 90s 的 LLM 超时才结算。
 */

let unavailableLogged = false

/**
 * 找 host 的 jobs 服务。
 * 插件被当作 bundle 装在 profile 根上时，`ctx.jobs` 不一定挂在插件上下文里；
 * cordis 的 `ctx.get('jobs')` 走服务注册表，能拿到同一份实例。
 * hasJobs/hasGet 在这里面算：外部再去碰 `ctx.jobs` 可能被宿主代理抛错，
 * 会被外层的 try 整个吞掉，反而看不到诊断行。
 * @returns {{service: any, source: 'ctx.jobs'|'ctx.get'|'none', hasJobs: string, hasGet: string}}
 */
export function collectorJobs(ctx) {
  let hasJobs = 'unreadable'
  let hasGet = 'unreadable'
  try { hasJobs = typeof ctx?.jobs } catch { /* noop */ }
  try { hasGet = typeof ctx?.get } catch { /* noop */ }
  try {
    if (typeof ctx?.jobs?.start === 'function') return { service: ctx.jobs, source: 'ctx.jobs', hasJobs, hasGet }
  } catch { /* noop */ }
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('jobs') : null
    if (typeof viaGet?.start === 'function') return { service: viaGet, source: 'ctx.get', hasJobs, hasGet }
  } catch { /* noop */ }
  return { service: null, source: 'none', hasJobs, hasGet }
}

export function jobSummary(result) {
  if (typeof result === 'string') return result
  if (result && typeof result === 'object') {
    if (typeof result.summary === 'string' && result.summary) return result.summary
    if (typeof result.done === 'number' || typeof result.segments === 'number') {
      const n = Number(result.done ?? result.segments ?? 0)
      return `完成 ${n} 项`
    }
  }
  return '已完成'
}

function abortError(signal) {
  const reason = signal?.reason
  const error = new Error(reason ? String(reason) : 'cancelled')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

/**
 * @param {any} ctx 插件上下文（ctx.jobs.start）
 * @param {string} label 例如 memory-collector · 聚合回填
 * @param {(signal: AbortSignal) => Promise<any>} fn 真正干活
 * @param {{journal?: Function, summary?: (result:any)=>string}} opts
 */
export async function runCollectorJob(ctx, label, fn, { journal = () => {}, summary = jobSummary } = {}) {
  const direct = async () => fn(new AbortController().signal)

  const { service, source, hasJobs, hasGet } = collectorJobs(ctx)
  if (!service) {
    if (!unavailableLogged) {
      unavailableLogged = true
      journal('collector-job-no-service', { label, hasJobs, hasGet })
    }
    return direct()
  }
  void source

  const startedAt = Date.now()
  const controller = new AbortController()
  let settled = false
  let outcome = null
  let failureError = null
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })

  const settle = (status, detail, result) => {
    if (settled) return
    settled = true
    outcome = { status, detail, result }
    resolveDone(outcome)
  }

  const spec = {
    kind: 'memory-collector',
    label,
    run(handle) {
      journal('collector-job-start', { label, via: source })
      try { handle?.updateProgress?.(label) } catch { /* noop */ }

      const execution = (async () => {
        try {
          if (controller.signal.aborted) throw abortError(controller.signal)
          const result = await fn(controller.signal)
          const line = summary(result)
          try { handle?.append?.(`${label} · ${line}`) } catch { /* noop */ }
          settle('done', line, result)
          return { status: 'done', detail: line, result }
        } catch (error) {
          if (controller.signal.aborted) {
            settle('killed', 'cancelled')
            return { status: 'killed', detail: 'cancelled' }
          }
          const message = String(error?.message ?? error)
          failureError = error
          settle('failed', message)
          return { status: 'failed', detail: message }
        }
      })()

      // 让 unhandled rejection 不至于冒出来；execution 自己已经 settle。
      execution.catch(() => {})

      return {
        done,
        cancel(reason) {
          if (!controller.signal.aborted) {
            try { controller.abort(reason) } catch { /* noop */ }
          }
          return done
        },
      }
    },
  }

  try {
    await service.start(spec)
  } catch (error) {
    if (!unavailableLogged) {
      unavailableLogged = true
      journal('collector-job-unavailable', { label, via: source, error: String(error?.message ?? error) })
    }
    return direct()
  }

  const final = await done
  journal('collector-job-settled', {
    label,
    status: final?.status ?? 'failed',
    ms: Date.now() - startedAt,
  })
  // 失败要继续抛给调用方：各 tick 原本的 catch 负责记日志/计失败次数。
  // 取消则安静返回 undefined（关闭进程、手动 job_kill 都不该被当成一次失败）。
  if (final?.status === 'failed') {
    throw failureError ?? new Error(final?.detail ?? 'collector job failed')
  }
  return outcome?.result
}

/** 测试用：允许每个测试重置「只记一次」标记。 */
export function resetCollectorJobStateForTest() {
  unavailableLogged = false
}
