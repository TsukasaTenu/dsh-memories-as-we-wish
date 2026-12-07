import test from 'node:test'
import assert from 'node:assert/strict'
import { segmentSkipReason } from '../lib/aggregate.js'
import { buildIncrementalPrompt, parseJsonLoose, repairJson } from '../lib/extract.js'

test('rule: only tool/system rows are skipped', () => {
  assert.equal(segmentSkipReason([
    { role: 'tool', text: '工具输出'.repeat(20) },
    { role: 'system', text: '系统块' },
  ]), 'all-tool-system')
})

test('rule: body shorter than 40 chars is skipped', () => {
  assert.equal(segmentSkipReason([
    { role: 'user', text: '在吗' },
    { role: 'assistant', text: '在的' },
  ]), 'body-too-short')
})

test('rule: ack-only user plus short assistant is skipped', () => {
  assert.equal(segmentSkipReason([
    { role: 'user', text: '嗯'.repeat(30) },
    { role: 'assistant', text: '好。' },
    { role: 'user', text: '好'.repeat(10) },
  ]), 'ack-only')
})

test('rule: substantive assistant reply or substantive user reply is not skipped', () => {
  const body = '今天把插件里的索引重写了一遍，顺便解释了为什么之前会重复插入。'.repeat(2)
  assert.equal(segmentSkipReason([
    { role: 'user', text: '嗯' },
    { role: 'assistant', text: body },
  ]), null)
  assert.equal(segmentSkipReason([
    { role: 'user', text: body },
    { role: 'assistant', text: '嗯' },
  ]), null)
})

test('prompt prefix is byte-identical when only the conversation changes', () => {
  const a = buildIncrementalPrompt([{ seq: 1, role: 'user', text: '第一段材料' }], { extraRules: 'RULES' })
  const b = buildIncrementalPrompt([{ seq: 2, role: 'assistant', text: '完全不同的材料' }], { extraRules: 'RULES' })
  const prefix = (s) => s.slice(0, s.indexOf('对话片段'))
  assert.ok(prefix(a).length > 100)
  assert.equal(prefix(a), prefix(b))
  assert.match(a, /\{"episodes":\[\]\}/)
})

test('repairJson fixes fences and trailing commas before retry', () => {
  const broken = '```json\n{"episodes":[{"title":"x"},],}\n```'
  assert.equal(parseJsonLoose(broken), null)
  const repaired = repairJson(broken)
  assert.deepEqual(repaired, { episodes: [{ title: 'x' }] })
})
