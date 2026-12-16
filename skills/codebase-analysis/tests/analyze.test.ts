import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCode } from '../src/code.ts'
import { instructions } from '../src/markdown.ts'
import { fileId, type Graph } from '../src/model.ts'

function fixture(files: Record<string,string>) {
  const graph: Graph = { nodes: Object.keys(files).map(path => ({
    id: fileId(path), kind: 'file', path, start: 1, end: 1, name: path, fingerprint: '', detail: 'module',
  })), edges: [], unresolved: [] }
  return { graph, read: (p: string) => files[p] }
}

test('resolve imports and methods, keep ambiguous names unresolved', async () => {
  const {graph, read} = fixture({
    'x.ts':'import {foo as x} from "./y"; function z(){x(); other()}',
    'y.ts':'export function foo(){}',
    'a.py':'from b import c as d\nclass A:\n def m(self): self.m();d()',
    'b.py':'def c(): pass',
    'src/lib.rs':'mod bar;use crate::bar::a; fn f(){a()}',
    'src/bar.rs':'pub fn a(){}',
    'z.js':'function other() {} const o = { fn(){}, member: other };',
  })
  await extractCode(graph,read)
  assert.deepEqual(graph.edges.filter(e=>e.kind === 'calls').map(e=>e.to),
    ['sym:y.ts#foo','sym:a.py#A.m','sym:b.py#c','sym:src/bar.rs#a'])
  assert.deepEqual(graph.unresolved.map(e => e.quotes), [['other']])
  assert.equal(graph.nodes.some(n=>n.name === 'fn'),false)
  assert.ok(graph.edges.some(e=>e.kind === 'references' && e.to === 'sym:z.js#other'))
})

test('Markdown deduplicates endpoints per block, preserves spellings and heading paths', () => {
  const files = { 'SKILL.md':'# **Title**\n`x.py` and `./x.py`\n## Sub\n- `x.py`\n  - `x.py`\n## Sub\n', 'x.py':'' }
  const {graph, read} = fixture(files)
  instructions(graph,['SKILL.md'],Object.keys(files),read)
  assert.deepEqual(graph.edges.map(e=>e.evidence.start),[2,4,5])
  assert.deepEqual(graph.edges[0].quotes,['x.py','./x.py'])
  assert.equal(graph.nodes.at(-1)?.id,'sec:SKILL.md#Title / Sub~2')
  assert.equal(graph.nodes.at(-1)?.unlinked,'참조 없음')
})

import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { execute } from '../src/commands.ts'
import { readCanon, writeView } from '../src/analyze.ts'
import { verifyEdges } from './acceptance/answers.ts'

test('analysis records evidence and the view can be rebuilt from canon alone', async () => {
  const root = mkdtempSync(join(tmpdir(),'ca-unit-'))
  execFileSync('git',['init','-q',root], { stdio: ['ignore', 'pipe', 'pipe'] })
  writeFileSync(join(root,'SKILL.md'),'---\nname: sample\n---\n# Flow\n`node <folder name>/index.js`\n\n`go`\n')
  writeFileSync(join(root,'index.js'),'function go() {}\ngo()\n')
  execFileSync('git',['-C',root,'add','.'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const args = {project:root,target:'sample','author-harness':'node','author-model':'unit','author-session':root}
  await execute('scope set',{...args,start:['SKILL.md']})
  await execute('analyze',{...args,root})
  const dir = join(root,'codebase-analysis','sample')
  const run = JSON.parse(readFileSync(join(dir,'runs/1.json'),'utf8'))
  assert.equal(run.commit,null)
  assert.equal(run.dirty,true)
  assert.equal((await execute('overview',{project:root,target:'sample'})).state,'준비됨')
  const graph = readCanon(dir)
  assert.equal(verifyEdges(root,graph),4)
  assert.equal(graph.manifest.counts.entry,2)
  assert.equal(graph.manifest.counts.mentions_code,2)
  writeView(dir,join(root,'recreated'))
  for (const file of ['index.md','sections/SKILL.md.md'])
    assert.deepEqual(readFileSync(join(dir,'view',file)),readFileSync(join(root,'recreated',file)))
})

test('parameters and locals shadow outer functions', async () => {
  const {graph,read} = fixture({'a.ts':'function fn() {} function run(fn: Function){fn()} function go(){const fn = () => 1; fn()}'})
  await extractCode(graph,read)
  assert.equal(graph.edges.filter(e=>e.kind === 'calls').length,0)
  assert.equal(graph.unresolved.length,2)
})
