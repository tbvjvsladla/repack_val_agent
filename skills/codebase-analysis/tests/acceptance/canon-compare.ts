import assert from 'node:assert/strict'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readCanon } from '../../src/analyze.ts'
import { compare, distinct, targets } from './common.ts'

const {values} = parseArgs({options:{stores:{type:'string'},targets:{type:'string'},final:{type:'boolean'}}})
assert.deepEqual(values.targets!.split(','),targets)
const [base,...stores] = distinct(values.stores!,values.final ? 4 : 2)
for (const target of targets) {
  const dir = join(base,target)
  assert.equal(readCanon(dir).manifest.scope.target,target)
  for (const store of stores) compare(dir,join(store,target))
}
console.log(values.final ? 'CANON_SAME_FINAL 3/3' : 'CANON_SAME 3/3')
