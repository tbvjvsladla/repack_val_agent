import assert from 'node:assert/strict'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readCanon } from '../../src/analyze.ts'
import { sectionReviews, proposalRows } from '../../src/proposal.ts'
import { pages } from './common.ts'

const {values:{store,target}} = parseArgs({options:{store:{type:'string'},target:{type:'string'}}})
assert(store && target === 'mini')
const dir = join(store,target)
const {nodes,manifest} = readCanon(dir)
assert.equal(manifest.scope.target,target)
const byId = new Map(nodes.map(n => [n.id,n]))
assert((await pages(store,target,'proposals')).some(p => !p.stale && p.source && p.target))
assert(sectionReviews(dir,byId,proposalRows(dir,byId)).sections.some(s => s.status === '검토 완료'))
console.log('ROUNDTRIP_OK')
