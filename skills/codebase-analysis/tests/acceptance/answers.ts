import '../../src/guard.ts'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Nodes } from 'mdast'
import { execute } from '../../src/commands.ts'
import { readCanon } from '../../src/analyze.ts'
import { readJson } from '../../src/store.ts'
import { sourceLines, type Graph, type Location, type Edge, type Unresolved } from '../../src/model.ts'

function reader(root: string) {
  const cache = new Map<string,string[]>()
  return ({path,start,end}: Location) => {
    if (!cache.has(path)) cache.set(path,sourceLines(readFileSync(join(root,path),'utf8')))
    const lines = cache.get(path)!
    assert.ok(start >= 1 && end >= start && end <= lines.length, path + ':' + start + '-' + end)
    return lines.slice(start-1,end).join('')
  }
}

export function verifyEdges(root: string, graph: Graph) {
  const nodes = new Map(graph.nodes.map(n => [n.id,n]))
  assert.equal(nodes.size,graph.nodes.length)
  const source = reader(root)
  for (const e of graph.edges) {
    const from = nodes.get(e.from), to = nodes.get(e.to)
    assert.ok(from && to && from.path === e.evidence.path, JSON.stringify(e))
    const text = source(e.evidence)
    assert.ok(e.quotes.length && e.quotes.every(q => q && text.includes(q)), JSON.stringify(e))
    if (e.kind === 'contains') assert.ok(e.quotes.includes(to.name))
  }
  return graph.edges.length
}

interface Row {
  file: string
  section: string[]
  lines: string
  rule: string
  quote: string
  expect: string
  target_path?: string
  target_symbol?: string
  target_symbol_line?: number
}

const rules = new Map(Object.entries({R1:'link',R2:'path',R3:'command-path',R4:'placeholder',R5:'name-match'}))

// Answer keys retain inline Markdown. Canonical section paths contain visible text.
function headingText(node: Nodes): string {
  if ('children' in node) return node.children.map(headingText).join('')
  if ('alt' in node) return node.alt ?? ''
  return 'value' in node ? node.value : ''
}

export function checkRows(root: string, graph: Graph, rows: Row[]) {
  const source = reader(root)
  const nodes = new Map(graph.nodes.map(n => [n.id,n]))
  for (const row of rows) {
    const [start,end] = row.lines.split('-').map(Number)
    const message = JSON.stringify(row)
    assert.ok(source({path:row.file,start,end}).includes(row.quote), message)
    const headings = row.section.map(title => headingText(fromMarkdown('# ' + title)))
    const section = graph.nodes.find(n => n.path === row.file && isDeepStrictEqual(n.headings,headings) &&
      n.start <= start && n.end >= end)
    assert.ok(section, message)
    const quote = row.quote.replace(/^`+|`+$/g,'')
    const same = (e: Edge | Unresolved) => e.from === section.id && e.evidence.start === start &&
      e.evidence.end === end && e.quotes.some(q => q === quote || quote.split(/\s+/).includes(q) ||
        (q.startsWith('<') && quote.includes(q)))
    const edges = graph.edges.filter(same)
    if (row.expect === 'edge') {
      assert.ok(edges.some(e => {
        const target = nodes.get(e.to)!
        return e.provenance === rules.get(row.rule) && target.path === row.target_path &&
          (row.target_symbol ? target.kind === 'sym' && target.name === row.target_symbol &&
            target.start === row.target_symbol_line : target.kind === 'file')
      }), message)
    } else {
      assert.equal(edges.length,0,message)
      if (row.expect !== 'no_edge') assert.ok(graph.unresolved.some(e =>
        same(e) && e.reason === row.expect && e.provenance === rules.get(row.rule)),message)
    }
  }
}

async function mini() {
  const base = mkdtempSync(join(tmpdir(),'ca-mini-'))
  const root = join(base,'root'), store = join(base,'store')
  cpSync(fileURLToPath(new URL('../fixtures/mini/',import.meta.url)), root, {recursive:true})
  const {scope,rows,target} = readJson(join(root,'answers.json'))
  execFileSync('git',['init','-q',root])
  execFileSync('git',['-C',root,'add','-f','--','.'])
  const args = {target,store,'author-harness':'node','author-model':'fixture','author-session':base}
  await execute('scope set',{...args,...scope})
  await execute('analyze',{...args,root})
  const graph = readCanon(join(store,target))
  verifyEdges(root,graph)
  checkRows(root,graph,rows)
  assert.deepEqual(new Set(graph.nodes.flatMap(n=>n.unlinked ?? [])),new Set(['끊긴 참조','저장소 밖 표기만','참조 없음']))
  assert.ok(!graph.unresolved.some(e=>e.evidence.start === 3))
  console.log('ANSWERS_OK mini')
}

if (import.meta.main) {
  const {values} = parseArgs({options:{mini:{type:'boolean'}, index:{type:'string'}, 'frozen-root':{type:'string'}, store:{type:'string'}}})
  if (values.mini) await mini()
  else {
    const index = values.index!
    let count = 0
    for (const {target,answers} of readJson(index).targets) {
      if (!answers) continue
      const key = readJson(join(dirname(index),answers))
      assert.equal(key.target,target)
      const root = join(values['frozen-root']!,target)
      const graph = readCanon(join(values.store!,target))
      assert.equal(graph.manifest.scope.target,target)
      const edges = verifyEdges(root,graph)
      checkRows(root,graph,key.rows)
      console.log({target,edges,rows:key.rows.length})
      count++
    }
    assert.equal(count,3)
    console.log('ANSWERS_OK 3/3')
  }
}
