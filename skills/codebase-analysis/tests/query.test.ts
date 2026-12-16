import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execute, render } from '../src/commands.ts'
import { page } from '../src/response.ts'

test('query by evidence and direction, preserve duplicate endpoints and stop cycles', async () => {
  const project = mkdtempSync(join(tmpdir(), 'ca-query-'))
  const store = join(project, 'data')
  const opts = { project, store, target: 'demo' }
  const author = { 'author-harness': 'node', 'author-model': 'unit', 'author-session': project }
  execFileSync('git', ['init', '-q', project])
  writeFileSync(join(project,'SKILL.md'), '# Heading\n- `first`\n- plain\n- `first`\n# Other\nplain')
  const file = join(project,'x.py')
  writeFileSync(file, 'def first():\n    second()\ndef second():\n    first()\n')
  execFileSync('git', ['-C',project,'add','.'])
  await execute('scope set', {...opts,...author,start:['SKILL.md']})
  await execute('analyze', {...opts,...author,root:project})
  const snapshot = () => readdirSync(store, {recursive:true,encoding:'utf8'}).map(p => [p,statSync(join(store,p)).mtimeMs])
  const before = snapshot()
  const run = (cmd: string, args = {}) => execute(cmd,{...opts,...args})
  const one = await run('neighbors',{point:'SKILL.md:2'})
  assert.equal(one.start_range_used,'SKILL.md:2-2')
  assert.equal(one.total,1)
  assert.equal((await run('bundle',{point:'SKILL.md:3'})).total,0)
  const opts2 = {point:'SKILL.md:2-4',limit:1}
  const a = await run('neighbors',opts2)
  assert.equal(a.remaining,1)
  const b = await run('neighbors',{...opts2,cursor:a.next})
  assert.equal(b.remaining,0)
  assert.deepEqual([...a.items,...b.items], (await run('neighbors',{point:opts2.point})).items)
  assert.equal((await run('bundle',{point:'SKILL.md:2',depth:10,edge:'mentions'})).total,2)
  const calls = {point:'x.py:2',edge:'calls'}
  for (const direction of ['in','out']) {
    const links = await run('neighbors',{...calls,direction})
    assert.equal(links.total,1)
    assert.equal(links.items[0][direction === 'in' ? 'to' : 'from'],'sym:x.py#first')
  }
  assert.equal((await run('bundle',{...calls,depth:10})).total,2)
  assert.equal((await run('overview')).items[0].unlinked,1)
  assert.equal((await run('unlinked',{reason:'참조 없음'})).items[0].name,'Other')
  const search = {kind:'file',query:'first()',text:true}
  assert.equal((await run('find',search)).total,1)
  writeFileSync(file,'first() changed')
  const changed = (await run('neighbors',{point:'SKILL.md:2','with-text':true})).items[0]
  assert.equal(changed.stale,true)
  assert.equal(changed.source.stale,false)
  assert.equal(changed.target.text,'first() changed')
  execFileSync('git', ['-C',project,'update-index','--force-remove','x.py'])
  assert.equal((await run('find',search)).total,0)
  execFileSync('git', ['-C',project,'add','x.py'])
  renameSync(file,file+'.old')
  symlinkSync(file+'.old',file)
  assert.equal((await run('find',search)).total,0)
  assert.deepEqual(snapshot(),before)
})

test('character and item limits include escaping, fences and continuation fields', () => {
  const text = '한😀"\n'.repeat(8000)
  const rows = [{text},{text:'after'}]
  let cursor
  let json = ''
  do {
    const current = page({cursor},'준비됨',rows)
    assert.ok(render(current,'md').length <= 15000)
    assert.equal(current.returned + current.remaining,current.total)
    const item = current.items[0]
    json += item.json_fragment
    cursor = current.next
    assert.ok(cursor)
    if (item.complete) break
  } while (cursor)
  assert.deepEqual(JSON.parse(json),rows[0])
  assert.deepEqual(page({cursor},'준비됨',rows).items,[rows[1]])
  assert.throws(() => page({cursor:'-1'},'준비됨',rows))
  assert.equal(page({query:'a'},'준비됨',Array(21).fill('a')).returned,10)
  assert.equal(page({},'준비됨',Array(21).fill('a')).returned,20)
})
