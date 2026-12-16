import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execute, render } from '../src/commands.ts'

async function fixture() {
  const project = mkdtempSync(join(tmpdir(), 'ca-proposal-'))
  cpSync(new URL('./fixtures/mini/', import.meta.url),project,{recursive:true})
  execFileSync('git',['init','-q',project])
  execFileSync('git',['-C',project,'add','.'])
  const author = {'author-harness':'node','author-model':'test','author-session':'first'}
  const query = (cmd:string,args={}) => execute(cmd,{project,target:'mini',...args})
  const write = (cmd:string,args={}) => query(cmd,{...author,...args})
  const confirm = (cmd:string,id:string) => execute(cmd,{project,...author,id,by:'tester'})
  const analyze = () => write('analyze',{root:project})
  await write('scope set',{start:['SKILL.md'],exclude:['other.py']})
  await analyze()
  return {project,query,write,confirm,analyze}
}

const section = 'sec:SKILL.md#Guide / Empty'
const input = {from:'SKILL.md:25',to:'task.py#run',type:'invokes',evidence:'SKILL.md:25-25'}

test('validate endpoints, merge authors, filter and page proposal edges', async () => {
  const {query,write,confirm} = await fixture()
  for (const invalid of [{to:'SKILL.md'},{to:'unknown'},{from:'task.py:1'},{type:'other'},{evidence:'SKILL.md:25-26'}])
    await assert.rejects(write('propose',{...input,...invalid}))
  await assert.rejects(write('review complete',{section}),/review none/)
  await assert.rejects(write('review none',{section,reason:' '}))
  assert.equal((await query('proposals')).total,0)
  const {id} = (await write('propose',input)).items[0]
  await write('propose',{...input,from:section,to:'sym:task.py#run','author-session':'second'})
  await write('propose',{...input,type:'governs'})
  await write('propose',{...input,to:'tool.ts'})
  await confirm('confirm',id)
  const list = await query('proposals',{section,'author-session':'second',type:'invokes',status:'확인됨'})
  assert.equal(list.total,1)
  assert.equal(list.items[0].authors.length,2)
  assert.equal(list.items[0].confirmation.by,'tester')
  assert.equal(list.items[0].multiple_types,true)
  const point = input.from
  const hidden = await query('bundle',{point,depth:1})
  assert.equal(hidden.total,0)
  assert.equal(hidden.excluded_proposals,3)
  const args = {point,'include-proposals':true,limit:2}
  const visible = await query('neighbors',args)
  assert.equal(visible.returned,2)
  assert.equal(visible.returned+visible.remaining,3)
  const last = await query('neighbors',{...args,cursor:visible.next})
  assert.equal(last.returned,1)
  assert.ok([...visible.items,...last.items].every(e => e.layer === 'proposal'))
  assert.equal((await query('overview')).items[0].reviews['검토 중'],1)
  await write('review complete',{section})
  assert.equal((await query('overview')).items[0].reviews['검토 완료'],1)
})

test('review queue, stale fingerprints, explicit reconfirmation and lost endpoints', async () => {
  const {project,query,write,confirm,analyze} = await fixture()
  const queue = () => query('queue',{'entry-only':true})
  const pending = await queue()
  assert.equal(pending.total+1,(await query('queue')).total)
  assert.ok(pending.items[0].reason)
  const {id} = (await write('propose',{...input,rationale:'x'.repeat(16000)})).items[0]
  const result = await query('proposals')
  assert.ok(result.truncated && result.next && render(result,'md').length <= 15000)
  await write('review complete',{section})
  for (const item of (await queue()).items) await write('review none',{section:item.id,reason:'test'})
  assert.equal((await queue()).total,0)
  const file = join(project,'SKILL.md')
  const text = readFileSync(file,'utf8')
  writeFileSync(file,text+'changed\n')
  await analyze()
  await write('propose',input)
  await confirm('confirm',id)
  assert.equal((await query('proposals',{status:'낡음'})).total,1)
  assert.equal((await queue()).total,1)
  assert.equal((await queue()).items[0].status,'낡음')
  await confirm('reconfirm',id)
  assert.equal((await query('proposals',{status:'확인됨'})).total,1)
  assert.equal((await queue()).total,1)
  writeFileSync(file,text.replace('## Empty','## Renamed'))
  await analyze()
  assert.equal((await query('proposals',{status:'끝점 없음'})).total,1)
  await assert.rejects(confirm('reconfirm',id))
  assert.equal((await query('overview')).items[0].missing_reviews[0].section,section)
  assert.equal((await query('neighbors',{point:'sym:task.py#run'})).excluded_proposals,0)
})

test('reject linked event files',async () => {
  const {project,write} = await fixture()
  await write('review none',{section,reason:'test'})
  symlinkSync(join(project,'SKILL.md'),join(project,'codebase-analysis/mini/proposals/proposals.jsonl'))
  await assert.rejects(write('propose',input),/Invalid event file/)
})
