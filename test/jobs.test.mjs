import test from 'node:test'
import assert from 'node:assert/strict'
import { runCollectorJob, collectorJobs, resetCollectorJobStateForTest } from '../lib/jobs.js'
import { callExtract, callExtractWithRetry } from '../lib/extract.js'

function fakeContext({ throwStart = false } = {}) {
  const calls = { starts: 0, append: [], progress: [] }
  let job = null
  const ctx = {
    jobs: {
      start(spec) {
        calls.starts++
        if (throwStart) throw new Error('no controller')
        const handle = {
          id: 'memory-collector-test',
          updateProgress(line) { calls.progress.push(line) },
          append(text) { calls.append.push(text) },
        }
        job = spec.run(handle)
        calls.spec = spec
        return { id: handle.id }
      },
    },
  }
  return { ctx, calls, getJob: () => job }
}

test('registers a memory-collector job and resolves done', async () => {
  const { ctx, calls, getJob } = fakeContext()
  const out = await runCollectorJob(ctx, 'memory-collector · 聚合回填', async () => ({ segments: 3 }))
  assert.deepEqual(out, { segments: 3 })
  assert.equal(calls.spec.kind, 'memory-collector')
  assert.equal(calls.spec.label, 'memory-collector · 聚合回填')
  assert.deepEqual(calls.progress, ['memory-collector · 聚合回填'])
  assert.equal(calls.append.length, 1)
  assert.match(calls.append[0], /聚合回填/)

  const result = await getJob().done
  assert.equal(result.status, 'done')
  assert.match(result.detail, /3 项/)
})

test('falls back to direct execution when no job controller exists', async () => {
  let ran = false
  const out = await runCollectorJob({}, 'memory-collector · 日主线', async (signal) => {
    ran = true
    assert.equal(signal instanceof AbortSignal, true)
    return 'ok'
  })
  assert.equal(ran, true)
  assert.equal(out, 'ok')
})

test('maps a thrown error to failed, settles done, and rethrows to the caller', async () => {
  const { ctx, getJob } = fakeContext()
  await assert.rejects(
    runCollectorJob(ctx, 'memory-collector · 事实回填', async () => {
      throw new Error('boom')
    }),
    /boom/,
  )
  const result = await getJob().done
  assert.equal(result.status, 'failed')
  assert.match(result.detail, /boom/)
})

test('cancel aborts and resolves done as killed', async () => {
  const { ctx, getJob } = fakeContext()
  let started = false
  const running = runCollectorJob(ctx, 'memory-collector · 月摘要', (signal) => new Promise((_, reject) => {
    started = true
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
  }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(started, true)
  const job = getJob()
  await job.cancel('stop')
  const result = await job.done
  assert.equal(result.status, 'killed')
  await running
})

test('external abort interrupts callExtract without waiting for the LLM stream', async () => {
  const hanging = {
    stream() {
      return {
        [Symbol.asyncIterator]() {
          return { next: () => new Promise(() => {}), return: async () => ({ done: true }) }
        },
      }
    },
  }
  const controller = new AbortController()
  const pending = callExtract(hanging, { prompt: 'x', signal: controller.signal, timeoutMs: 30_000 })
  controller.abort('stop')
  const r = await pending
  assert.equal(r.ok, false)
  assert.equal(r.aborted, true)
  assert.match(String(r.error), /stop/)
})

test('an already-aborted signal starts no LLM stream and is not retried', async () => {
  let streams = 0
  const llm = { stream() { streams++; throw new Error('should not stream') } }
  const controller = new AbortController()
  controller.abort('stop')
  const one = await callExtract(llm, { prompt: 'x', signal: controller.signal })
  assert.equal(one.ok, false)
  assert.equal(one.aborted, true)
  const two = await callExtractWithRetry(llm, { prompt: 'x', signal: controller.signal })
  assert.equal(two.aborted, true)
  assert.equal(streams, 0)
})

test('finds the jobs service through ctx.get when ctx.jobs is not exposed', async () => {
  const calls = { starts: 0 }
  const service = {
    start(spec) {
      calls.starts++
      const handle = { id: 'memory-collector-via-get', updateProgress() {}, append() {} }
      spec.run(handle)
      return { id: handle.id }
    },
  }
  const ctx = { get(name) { return name === 'jobs' ? service : undefined } }
  assert.equal(collectorJobs(ctx).source, 'ctx.get')
  const out = await runCollectorJob(ctx, 'memory-collector · 日主线', async () => 'ok')
  assert.equal(out, 'ok')
  assert.equal(calls.starts, 1)
})

test('reports no service and falls back when neither ctx.jobs nor ctx.get resolves', async () => {
  assert.equal(collectorJobs({}).source, 'none')
  assert.equal(collectorJobs({ get: () => null }).source, 'none')
})

test('start failure falls back and journals collector-job-unavailable once', async () => {
  resetCollectorJobStateForTest()
  const { ctx } = fakeContext({ throwStart: true })
  const journal = []
  let ran = 0
  const first = await runCollectorJob(ctx, 'memory-collector · 索引优化', async () => { ran++; return 'first' }, {
    journal: (kind, detail) => journal.push({ kind, detail }),
  })
  assert.equal(first, 'first')
  assert.equal(ran, 1)
  assert.equal(journal.filter(x => x.kind === 'collector-job-unavailable').length, 1)

  const second = await runCollectorJob(ctx, 'memory-collector · 索引优化', async () => { ran++; return 'second' }, {
    journal: (kind, detail) => journal.push({ kind, detail }),
  })
  assert.equal(second, 'second')
  assert.equal(ran, 2)
  assert.equal(journal.filter(x => x.kind === 'collector-job-unavailable').length, 1)
})

test('a context whose service access throws still yields a clean "none" instead of throwing', () => {
  const ctx = {
    get jobs() { throw new Error('service not available in this scope') },
    get() { throw new Error('service not available in this scope') },
  }
  const found = collectorJobs(ctx)
  assert.equal(found.source, 'none')
  assert.equal(found.service, null)
  assert.equal(found.hasJobs, 'unreadable')
  assert.equal(found.hasGet, 'function')
})
