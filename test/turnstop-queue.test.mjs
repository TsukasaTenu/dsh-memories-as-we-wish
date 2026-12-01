import test from 'node:test'
import assert from 'node:assert/strict'

import { createIndexQueue } from '../index.js'

const agent = (id) => ({ session: { header: { id } } })

test('turn-stop index queue: enqueue returns before indexing, drain runs next macrotask', async () => {
  const seen = []
  const queue = createIndexQueue(a => seen.push(a.session.header.id))
  const started = Date.now()
  assert.equal(queue.enqueue(agent('s1')), true)
  assert.equal(queue.pendingCount(), 1)
  assert.deepEqual(seen, [], 'enqueue 必须同步返回，索引不能在这里跑')
  assert.ok(Date.now() - started < 20, `enqueue 耗时 ${Date.now() - started}ms，应 <20ms`)
  await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(seen, ['s1'])
  assert.equal(queue.pendingCount(), 0)
})

test('turn-stop index queue: same session merges, different sessions drain once each', async () => {
  const seen = []
  let drains = 0
  const queue = createIndexQueue(a => { drains++; seen.push(a.session.header.id) })
  queue.enqueue(agent('s1'))
  queue.enqueue(agent('s1'))
  queue.enqueue(agent('s2'))
  assert.equal(queue.pendingCount(), 2)
  queue.drainNow()
  assert.deepEqual(seen.sort(), ['s1', 's2'])
  assert.equal(drains, 2)
  assert.equal(queue.pendingCount(), 0)
})
