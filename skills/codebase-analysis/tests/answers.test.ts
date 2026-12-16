import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import type { Graph } from '../src/model.ts'
import { checkRows } from './acceptance/answers.ts'

test('answer sections compare visible titles and preserve the heading path', () => {
  const root = join(import.meta.dirname, 'fixtures/mini')
  const graph: Graph = {
    nodes: [{id:'sec:ref.md#Reference', kind:'sec', name:'Reference', path:'ref.md',
      headings:['Reference'], start:1, end:6, fingerprint:''}],
    edges: [], unresolved: [],
  }
  const check = (section: string[]) => checkRows(root, graph, [{
    file:'ref.md', section, lines:'6-6', quote:'`Unknown`', rule:'R5', expect:'no_edge',
  }])
  check(['**Ref**`er`[ence](doc.md)'])
  assert.throws(() => check(['`References`']), assert.AssertionError)
  assert.throws(() => check(['Ref', 'erence']), assert.AssertionError)
})
