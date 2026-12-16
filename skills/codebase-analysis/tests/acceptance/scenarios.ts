import '../../src/guard.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { execute, parseCli } from '../../src/commands.ts'
import { init, latestRoot, readJson, targetDir } from '../../src/store.ts'
import type { Request } from '../mcp-client.ts'

const cli = fileURLToPath(new URL('../../src/cli.ts',import.meta.url))
const author = {'author-harness':'node','author-model':'fixture','author-session':'scenarios'}

async function query(argv:string[], request?:Request) {
  const result = JSON.parse(execFileSync(process.execPath,[cli,...argv],{encoding:'utf8'}))
  if (request) {
    const {name,args} = parseCli(argv)
    const reply = await request('tools/call',{name,arguments:args})
    assert.ok(!reply.isError,reply.content[0].text)
    assert.equal(reply.content.length,1)
    assert.deepEqual(JSON.parse(reply.content[0].text),result)
  }
  assert.equal(result.state,'준비됨')
  assert.equal(result.returned,result.items.length)
  assert.equal(result.returned+result.remaining,result.total)
  return result
}

type Endpoint = {kind:string, path:string, name:string, start:number}
type Item = {target:Endpoint, evidence:{start:number,end:number}, layer:string, provenance:string, quotes:string[]}
function endpoint({target:t}:Item) {
  return t.path + (t.kind === 'sym' ? '#' + t.name : '')
}

async function scenarios(key:ReturnType<typeof readJson>, store:string, scratch:string, request?:Request) {
  const {target,scenarios:[a,b,c]} = key
  const base = ['--target',target,'--store',store]
  const bundle = await query(['bundle',a.start,...base,'--depth','1','--limit','20'],request)
  assert.equal(bundle.start_range_used,a.expect.start_range_used)
  for (const dest of a.expect.must_include) assert.ok(bundle.items.some((e:Item)=>endpoint(e)===dest),dest)

  const isolated = mkdtempSync(join(scratch,'proposals-'))
  init(isolated)
  for (const part of ['scope.json','canon','runs']) {
    cpSync(join(store,target,part),join(isolated,target,part),{recursive:true})
  }
  assert.equal(b.seed_proposals.length,3)
  for (const p of b.seed_proposals) {
    await execute('propose',{...author,target,store:isolated,from:b.start,to:p.to_path+'#'+p.to_symbol,
      type:p.type,evidence:p.from_file+':'+p.evidence_lines})
  }
  const proposalArgs = ['neighbors',b.start,'--target',target,'--store',isolated]
  const hidden = await query(proposalArgs,request)
  assert.equal(hidden.total,0)
  assert.equal(hidden.excluded_proposals,3)
  const shown = await query([...proposalArgs,'--include-proposals'],request)
  assert.equal(shown.returned,3)
  assert.ok(shown.items.every((e:Item)=>e.layer==='proposal'))
  assert.deepEqual(shown.items.map(endpoint).sort(),b.seed_proposals.map((p:{to_path:string,to_symbol:string})=>p.to_path+'#'+p.to_symbol).sort())

  const neighbors = ['neighbors',c.start,...base,'--direction','out','--edge',c.edge ?? 'mentions-code']
  const limited = await query([...neighbors,'--limit','2'],request)
  assert.equal(limited.returned,2)
  assert.equal(limited.truncated,true)
  let page = await query(neighbors,request)
  const all:Item[] = [...page.items]
  while (page.truncated) {
    assert.ok(page.next && page.returned)
    page = await query([...neighbors,'--cursor',page.next],request)
    all.push(...page.items)
    assert.ok(all.length <= limited.total)
  }
  assert.equal(limited.returned+limited.remaining,all.length)
  assert.deepEqual(limited.items,all.slice(0,2))
  assert.ok(all.length>=c.expect.total_min)
  const provenance:Record<string,string> = {R1:'link',R2:'path',R3:'command-path',R4:'placeholder',R5:'name-match'}
  for (const row of c.must_exist) {
    assert.ok(all.some(e=>endpoint(e)===(row.target ?? row.target_path) && e.layer==='canon' &&
      e.evidence.start+'-'+e.evidence.end===row.lines && e.provenance===provenance[row.rule] &&
      (!row.target_symbol_line || e.target.start===row.target_symbol_line) &&
      e.quotes.includes(row.quote.replace(/^`+|`+$/g,''))),JSON.stringify(row))
  }
  console.log(target,'bundle, proposals, truncation OK')
}

async function mini(request:Request) {
  const scratch = mkdtempSync(join(tmpdir(),'ca-equiv-'))
  const root = join(scratch,'root'), store = join(scratch,'store')
  cpSync(new URL('../fixtures/mini/',import.meta.url),root,{recursive:true})
  execFileSync('git',['init','-q',root])
  execFileSync('git',['-C',root,'add','-f','--','.'])
  const {scope,target} = readJson(join(root,'answers.json'))
  await execute('scope set',{...author,target,store,...scope})
  await execute('analyze',{...author,target,store,root})
  await scenarios({target,scenarios:[
    {start:'SKILL.md:8',expect:{start_range_used:'SKILL.md:8-8',must_include:['task.py#run']}},
    {start:'SKILL.md:25',seed_proposals:[['task.py','run'],['tool.ts','duplicate'],['lib.rs','check']].map(
      ([to_path,to_symbol])=>({to_path,to_symbol,type:'describes',from_file:'SKILL.md',evidence_lines:'25-25'}))},
    {start:'SKILL.md:5-8',edge:'mentions',expect:{total_min:3},must_exist:[{target:'task.py',lines:'7-7',rule:'R2',quote:'task.py'}]},
  ]},store,scratch,request)
}

export async function run(request?:Request) {
  const {values:v} = parseArgs({options:{mini:{type:'boolean'},via:{type:'string'},index:{type:'string'},
    store:{type:'string'},'frozen-root':{type:'string'},scratch:{type:'string'}}})
  if (v.mini && request) {
    await mini(request)
    console.log('EQUIV_OK mini')
    return
  }
  if (!request) assert.equal(v.via,'cli')
  const store = resolve(v.store!)
  const scratch = v.scratch ?? join(dirname(store),'scratch')
  mkdirSync(scratch,{recursive:true})
  const targets = new Set<string>()
  for (const {target,answers} of readJson(v.index!).targets) {
    if (!answers) continue
    const key = readJson(join(dirname(v.index!),answers))
    assert.equal(key.target,target)
    assert.equal(latestRoot(targetDir(store,target)),realpathSync(join(v['frozen-root']!,target)))
    await scenarios(key,store,scratch,request)
    targets.add(target)
  }
  assert.equal(targets.size,3)
  console.log(request?'EQUIV_OK 9/9':'SCENARIOS_OK 9/9')
}

if (import.meta.main) await run()
