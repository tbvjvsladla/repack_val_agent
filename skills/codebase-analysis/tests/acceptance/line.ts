import assert from 'node:assert/strict'
import { basename, dirname, join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { readCanon } from '../../src/analyze.ts'
import { readJson } from '../../src/store.ts'
import { sectionReviews, proposalRows } from '../../src/proposal.ts'
import { harnesses, pages, targets, text } from './common.ts'

const {values} = parseArgs({options:{workspace:{type:'string'},cells:{type:'string'}}})
const notes = dirname(values.cells!)
const workspace = resolve(values.workspace!)
const store = join(workspace,'codebase-analysis')
const harness = basename(workspace).slice(2)
const i = harnesses.indexOf(harness)
assert(i >= 0 && basename(workspace) === 'w-'+harness)
const model = ['sonnet','gpt-6.1-terra','gemini-4-hydrogen-medium'][i]
const cells = readJson(values.cells!)
assert.deepEqual(cells.map(c => c.target).sort(),targets.toSorted())
for (const record of cells) {
  const {cell,target,sessions} = record
  assert.equal(cell,'rv-'+harness+'-'+['pm','wdi','sr'][targets.indexOf(target)])
  assert.equal(record.harness,harness)
  assert.equal(record.store,store)
  const sessionLimit = cell === 'rv-codex-sr' ? 4 : 3
  assert(Array.isArray(sessions) && sessions.length >= 1 && sessions.length <= sessionLimit)
  const dir = join(store,target)
  const {nodes} = readCanon(dir)
  const byId = new Map(nodes.map(n => [n.id,n]))
  const {sections} = sectionReviews(dir,byId,proposalRows(dir,byId))
  let valid = false, reviewed = false
  for (const [n,{author_session,native_id,receipt}] of sessions.entries()) {
    assert.equal(author_session,cell+'/s'+(n+1))
    assert.match(native_id,/^[a-f0-9-]{36}$/i)
    const r = readJson(receipt)
    assert.deepEqual([r.exit,r.session,r.author_session,r.harness,r.model,r.effort,r.store],
      [0,native_id,author_session,harness,model,'medium',store])
    assert.equal(r.observed,['claude-sonnet-5-5',null,model][i])
    assert(text(join(dirname(receipt),r.stdout)).includes(native_id))
    text(join(dirname(receipt),r.stderr))
    const ours = a => a.session === author_session && a.harness === harness && a.model === model
    const rows = await pages(store,target,'proposals',{'author-session':author_session})
    valid ||= rows.some(p => p.authors.some(ours) && !p.stale && !p.missing && p.source?.kind === 'sec'
      && (p.target?.kind === 'sym' || byId.get(p.to)?.detail === 'module')
      && ['governs','implemented-by','invokes','verified-by','describes'].includes(p.type))
    reviewed ||= sections.some(s => s.status === '검토 완료' && ours(s.mark!.author))
  }
  assert(valid,cell)
  const queue = (await pages(store,target,'queue',{'entry-only':true})).map(n => n.id).sort()
  const entries = sections.filter(s => s.node.entry)
  assert.deepEqual(queue,entries.filter(s => s.status !== '검토 완료').map(s => s.node.id).sort())
  const path = join(notes,'acceptance',cell+'.json')
  if (!queue.length && !existsSync(path)) {
    console.log(cell,'갈래 1')
    continue
  }
  assert(reviewed)
  const decision = readJson(path)
  for (const key of ['cell','target','sessions','harness','store']) assert.deepEqual(decision[key],record[key])
  assert(decision.orchestrator_reason.trim() && decision.decided_by.trim())
  assert(decision.decided_utc.endsWith('Z') && Number.isFinite(Date.parse(decision.decided_utc)))
  assert.deepEqual(decision.counts,{entry:entries.length,complete:entries.length-queue.length,remaining:queue.length})
  assert.equal(decision.worker_return,join(notes,'returns',cell+'-s'+sessions.length+'.json'))
  const returned = readJson(decision.worker_return)
  assert.equal(returned.cell,cell)
  assert.equal(typeof returned.done,'boolean')
  assert.equal(typeof returned.notes,'string')
  assert.deepEqual(returned.remaining,decision.remaining)
  assert.deepEqual(returned.remaining.map(r => { assert(r.reason.trim()); return r.section }).sort(),queue)
  console.log(cell,'갈래 2')
}
console.log('LINE_OK',harness,'3/3')
