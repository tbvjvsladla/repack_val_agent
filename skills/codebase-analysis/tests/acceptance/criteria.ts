import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readCanon, readRows } from '../../src/analyze.ts'
import { latestRoot, readJson } from '../../src/store.ts'
import { sourceLines } from '../../src/model.ts'
import { verifyEdges } from './answers.ts'
import { compare, frozen, pages, text } from './common.ts'

function installation(skill: string, evidence: string, store: string) {
  const receipt = readJson(join(evidence,'install.json'))
  assert.equal(realpathSync(receipt.cwd),realpathSync(skill))
  assert.deepEqual(receipt.argv.slice(0,2),['npm','ci'])
  assert.equal(receipt.exit,0)
  assert.match(text(join(evidence,receipt.log)),/added \d+ packages?|npm (verbose exit 0|info ok)/)
  const lock = join(skill,'package-lock.json')
  execFileSync('cmp',[join(evidence,receipt.lock),lock])
  for (const [path,dep] of Object.entries<any>(readJson(lock).packages))
    if (path && !dep.optional) assert.equal(readJson(join(skill,path,'package.json')).version,dep.version,path)
  for (const file of ['README.md','.gitignore'])
    execFileSync('cmp',[join(skill,'assets/store',file),join(store,file)])
}

export async function check(skill: string,store: string,target: string,root: string,scratch: string,full: boolean) {
  const {execute} = await import(join(skill,'src/commands.ts'))
  const original = join(store,target)
  assert.equal(realpathSync(latestRoot(original)!),realpathSync(root))
  mkdirSync(scratch,{recursive:true})
  const tmp = mkdtempSync(join(scratch,target+'-'))
  const test = join(tmp,'store')
  const dir = join(test,target)
  const author = { harness:'node',model:'criteria',session:tmp }
  const write = (name: string,args = {}) => execute(name,{store:test,...(name === 'confirm' ? {} : {target}),
    'author-harness':author.harness,'author-model':author.model,'author-session':author.session,...args})
  const read = (name: string,args = {}) => pages(test,target,name,args,execute,true)
  await write('scope set',{file:join(original,'scope.json')})
  await write('analyze',{root})
  compare(original,dir)
  const graph = readCanon(dir)
  assert.equal(graph.manifest.scope.target,target)
  verifyEdges(root,graph)
  const nodes = new Map(graph.nodes.map(n => [n.id,n]))
  const lengths = new Map<string,number>()
  function length(path: string) {
    if (!lengths.has(path)) lengths.set(path,sourceLines(text(join(root,path))).length)
    return lengths.get(path)!
  }
  function location(row: any) {
    const n = nodes.get(row.id)!
    assert.deepEqual([row.path,row.start,row.end,row.stale],[n.path,n.start,n.end,false])
    assert(n.start > 0 && n.end >= n.start && n.end <= length(n.path))
  }
  const unlinked = await read('unlinked')
  assert.deepEqual(unlinked.map(n => [n.id,n.reason]),graph.nodes.filter(n => n.unlinked).map(n => [n.id,n.unlinked]))
  unlinked.forEach(location)
  if (!full) return

  const [section,other] = graph.nodes.filter(n => n.kind === 'sec' && n.name !== '(frontmatter)')
  const code = graph.nodes.find(n => n.detail === 'module')!
  const from = section.id
  const proposal = {from,to:code.id,type:'describes',evidence:section.path+':'+section.start+'-'+section.end}
  await assert.rejects(write('propose',{...proposal,to:'missing:'}),/Unknown or ambiguous/)
  await assert.rejects(write('propose',{...proposal,from:'missing:'}),/Unknown section/)
  await assert.rejects(write('review complete',{section:other.id}),/review none/)
  const {id} = (await write('propose',proposal)).items[0]
  const [p] = await read('proposals')
  assert.equal(p.id,id)
  assert.equal(p.status,'제안됨')
  assert.deepEqual(p.authors,[author])
  assert.equal(p.confirmation,undefined)
  function edge(e: any,layer: string) {
    assert.equal(e.layer,layer)
    assert(e.provenance && e.kind && e.stale === false)
    location(e.source)
    location(e.target)
    assert.equal(e.source.id,e.from)
    assert.equal(e.target.id,e.to)
    assert(e.evidence.path === e.source.path && e.evidence.start >= 1 && e.evidence.end >= e.evidence.start)
    assert(e.evidence.end <= length(e.evidence.path))
  }
  edge(p,'proposal')
  for (const name of ['neighbors','bundle']) {
    const point = graph.edges.find(e => e.kind !== 'contains')!.from
    const rows = await read(name,{point})
    assert(rows.length)
    rows.forEach(e => edge(e,'canon'))
    const excluded = await execute(name,{store:test,target,point:from})
    assert(excluded.excluded_proposals >= 1)
    assert((await read(name,{point:from})).every(e => e.layer === 'canon'))
    const included = await read(name,{point:from,'include-proposals':true})
    edge(included.find(e => e.id === id),'proposal')
  }
  const found = await read('find',{query:section.path})
  assert(found.some(n => n.id === from))
  found.forEach(location)
  assert.deepEqual(await read('scope show'),[graph.manifest.scope])
  assert.equal((await read('overview')).length,1)
  await read('status')
  const queue = await read('queue')
  queue.forEach(location)
  assert(queue.some(n => n.id === from && n.status === '검토 중'))
  assert(queue.some(n => n.id === other.id))
  await write('review complete',{section:from})
  await write('review none',{section:other.id,reason:'criteria'})
  assert(!(await read('queue')).some(n => [from,other.id].includes(n.id)))
  const marks = readRows<any>(join(dir,'proposals/reviews.jsonl'))
  assert.deepEqual(marks.map(m => [m.event,m.section,m.author,m.reason]),[
    ['review complete',from,author,undefined],['review none',other.id,author,'criteria']])
  assert.equal((await read('proposals'))[0].status,'제안됨')
  await write('confirm',{id,by:'criteria'})
  const [confirmed] = await read('proposals')
  assert.equal(confirmed.status,'확인됨')
  assert.equal(confirmed.confirmation.by,'criteria')
  assert.deepEqual(confirmed.confirmation.author,author)
  const copy = join(tmp,'root')
  execFileSync('git',['init','-q',copy])
  for (const {path} of graph.manifest.files)
    cpSync(join(root,path),join(copy,path))
  const file = join(copy,section.path)
  const lines = sourceLines(text(file))
  lines.splice(section.end,0,'\ncriteria change\n')
  writeFileSync(file,lines.join(''))
  execFileSync('git',['-C',copy,'add','-f','--','.'])
  await write('analyze',{root:copy})
  const [stale] = await read('proposals')
  assert(stale.id === id && stale.stale && stale.status === '낡음')
  assert.deepEqual(stale.confirmation,confirmed.confirmation)
  const mark = (await read('queue')).find(n => n.id === from)
  assert.equal(mark.status,'낡음')
  assert.deepEqual(mark.mark,marks[0])
  console.log({target,edges:graph.edges.length,unlinked:unlinked.length,scratch:tmp})
}

if (import.meta.main) {
  const {values:v} = parseArgs({options:{live:{type:'string'},target:{type:'string'},only:{type:'string'},
    'with-review':{type:'boolean'},index:{type:'string'},'frozen-root':{type:'string'},store:{type:'string'},scratch:{type:'string'}}})
  const base = resolve(v.live ?? '.')
  const skill = join(base,'skills/codebase-analysis')
  const evidence = v['with-review'] ? base : resolve('temp/codebase-analysis-261216')
  const store = v.live ? join(base,'codebase-analysis') : resolve(v.store!)
  installation(skill,evidence,store)
  if (v.live) {
    const full = !!v['with-review']
    assert.equal(v.target,full ? 'mini' : 'self-live')
    assert.equal(v.only,full ? undefined : '1,2,4')
    await check(skill,store,v.target!,base,join(evidence,'scratch'),full)
    console.log(full ? 'VARIANT_A_OK' : 'LIVE_OK')
  } else {
    const rows = frozen(v.index!,v['frozen-root']!)
    for (const {target,scope} of rows) {
      assert.deepEqual(readJson(join(store,target,'scope.json')),readJson(join(dirname(v.index!),scope)))
      await check(skill,store,target,resolve(v['frozen-root']!,target),resolve(v.scratch!),true)
    }
    frozen(v.index!,v['frozen-root']!)
    console.log('CRITERIA_OK 7/7')
  }
}
