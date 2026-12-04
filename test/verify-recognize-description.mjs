// 校验 memory_recognize 工具描述与训练员给定原文完全一致（逐字）。
// 基准文件由训练员原样落盘：C:\Users\Admin\Desktop\T3\_recognize-description.txt
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { FACTS_TOOL_DESCRIPTION } from '../lib/facts.js'

const here = dirname(fileURLToPath(import.meta.url))
const EXPECTED = readFileSync(join(here, '..', '..', '_recognize-description.txt'), 'utf8').replace(/\r?\n+$/, '')
const actual = FACTS_TOOL_DESCRIPTION
const equal = actual === EXPECTED

console.log(JSON.stringify({
  equal,
  actualLength: [...String(actual ?? '')].length,
  expectedLength: [...EXPECTED].length,
}, null, 2))

test('memory_recognize description 与原文文件完全相等（逐字）', () => {
  assert.equal(actual, EXPECTED)
})
