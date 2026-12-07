import test from 'node:test'
import assert from 'node:assert/strict'
import { runCollectorJob } from '../lib/jobs.js'
import { callExtract, callExtractWithRetry } from '../lib/extract.js'

test('runs the collector work directly and returns its result', async () => {
  let ran = 0
  const out = await runCollectorJob({}, '聚合回填', async (signal) => {
    ran++
    assert.equal(signal instanceof AbortSignal, true)
    return { segments: 3 }
  }, { journal: () => {}, summary: () => '3 段' })
  assert.equal(ran, 1)
  assert.deepEqual(out, { segments: 3 })
})

test('rethrows a collector failure to the caller', async () => {
  await assert.rejects(
    runCollectorJob({}, '事实回填', async () => { throw new Error('boom') }),
    /boom/,
  )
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
