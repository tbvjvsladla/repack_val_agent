import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from './commands.ts'
import { inputs, readJson, readScope } from './store.ts'
import { extractCode, isCode } from './code.ts'
import { instructions } from './markdown.ts'
import { fileId, fingerprint, sourceLines, type Graph, type Manifest, type Edge, type Unresolved } from './model.ts'

export function readRows<T>(path: string): T[] {
  return readFileSync(path,'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

export function readCanon(dir: string): Graph & { manifest: Manifest } {
  const base = join(dir,'canon')
  return {
    manifest: readJson(join(base,'manifest.json')),
    nodes: readRows(join(base,'nodes.jsonl')),
    edges: readRows(join(base,'edges.jsonl')),
    unresolved: readRows(join(base,'unresolved.jsonl')),
  }
}

export function writeView(dir: string, dest = join(dir, 'view')) {
  const {manifest,nodes,edges} = readCanon(dir)
  const index = ['# ' + manifest.scope.target, '', ...Object.entries(manifest.counts).map(([key,n]) => '- ' + key + ' ' + n)]
  const missing = ['', '## 미연결', '']
  const grouped = Map.groupBy(edges, e => e.from)
  const sections = nodes.filter(n => n.kind === 'sec')
  for (const [path,items] of Map.groupBy(sections, n => n.path)) {
    if (path.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Invalid section path')
    const file = 'sections/' + path + '.md'
    const view = ['# ' + path]
    index.push('', '## [' + path + '](' + encodeURI(file).replaceAll('#','%23') + ')', '')
    for (const section of items.sort((a,b) => a.start - b.start)) {
      const outgoing = grouped.get(section.id) ?? []
      const lines = path + ':' + section.start + '-' + section.end
      index.push('  '.repeat(section.headings!.length - 1) + '- ' + section.name + ' (' + outgoing.length + ')')
      view.push('', '## ' + section.headings!.join(' / '), '', lines, '')
      for (const e of outgoing) view.push('- ' + e.to + ' (' + e.provenance + ', ' + path + ':' + e.evidence.start + '-' + e.evidence.end + ')')
      if (section.unlinked) missing.push('- ' + section.id + ' (' + lines + ') ' + section.unlinked)
    }
    mkdirSync(dirname(join(dest,file)), {recursive:true})
    writeFileSync(join(dest,file), view.join('\n') + '\n')
  }
  mkdirSync(dest, {recursive:true})
  writeFileSync(join(dest,'index.md'), [...index,...missing].join('\n') + '\n')
}

function cmp(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0 }
function order(a: Edge | Unresolved, b: Edge | Unresolved) {
  return cmp(a.from,b.from) || cmp('to' in a ? a.to : '', 'to' in b ? b.to : '') ||
    cmp(a.kind,b.kind) || cmp(a.provenance,b.provenance) || cmp(a.evidence.path,b.evidence.path) ||
    a.evidence.start - b.evidence.start || a.evidence.end - b.evidence.end
}

function record(dir: string, root: string, author: Context['author']) {
  const git = (...args: string[]) => execFileSync('git',['-C',root,...args], {encoding:'utf8',maxBuffer:128*1024*1024}).trim()
  const pkg = fileURLToPath(new URL('../',import.meta.url))
  const {version, dependencies} = readJson(join(pkg,'package.json'))
  const versions = Object.fromEntries(Object.keys(dependencies).map(name =>
    [name, readJson(join(pkg,'node_modules',name,'package.json')).version]))
  const runs = join(dir,'runs')
  mkdirSync(runs, {recursive:true})
  const next = readdirSync(runs).filter(s => /^\d+\.json$/.test(s)).reduce((n,s) => Math.max(n,parseInt(s)+1),1)
  const run = {root, commit: spawnSync('git',['-C',root,'rev-parse','--verify','--quiet','HEAD'],{encoding:'utf8'}).stdout.trim() || null,
    dirty: !!git('status','--porcelain'), author, version, node: process.version, dependencies: versions, time: new Date().toISOString()}
  writeFileSync(join(runs,next + '.json'), JSON.stringify(run,null,2) + '\n', {flag:'wx'})
}

export async function analyze(ctx: Context) {
  const root = realpathSync(resolve(ctx.project,String(ctx.args.root)))
  const dir = ctx.dir!
  const scope = readScope(dir,ctx.args.target!)
  const { files, tracked } = inputs(root,ctx.store,scope)
  const graph: Graph = {nodes:[], edges:[], unresolved:[]}
  const manifest: Manifest = {schema_version:1,scope,files:[],counts:{}}
  const sources = new Map<string,string>()
  for (const path of files) {
    const bytes = readFileSync(join(root,path))
    const hash = fingerprint(bytes)
    manifest.files.push({path,fingerprint:hash})
    const text = bytes.toString()
    if (isCode(path) || /\.(md|markdown)$/i.test(path) || scope.start.includes(path)) sources.set(path,text)
    graph.nodes.push({id:fileId(path), path, start:1, end:sourceLines(text).length, kind:'file',
      name:basename(path), detail:isCode(path) ? 'module' : 'file', fingerprint:hash})
  }
  const read = (path:string) => sources.get(path)!
  await extractCode(graph,read)
  instructions(graph,scope.start,tracked,read)
  graph.nodes.sort((a,b) => cmp(a.id,b.id))
  graph.edges.sort(order)
  graph.unresolved.sort(order)
  const code = new Set(graph.nodes.filter(n => n.kind === 'sym' || n.detail === 'module').map(n => n.id))
  manifest.counts = {
    files:files.length, nodes:graph.nodes.length, edges:graph.edges.length, unresolved:graph.unresolved.length,
    sections:graph.nodes.filter(n=>n.kind === 'sec').length, entry:graph.nodes.filter(n=>n.entry).length,
    mentions_code:graph.edges.filter(e=>e.kind === 'mentions' && code.has(e.to)).length,
    unlinked:graph.nodes.filter(n=>n.unlinked).length,
  }
  record(dir,root,ctx.author)
  const canon = join(dir,'canon')
  for (const sub of [canon,join(dir,'view')]) rmSync(sub,{recursive:true,force:true})
  mkdirSync(canon)
  writeFileSync(join(canon,'manifest.json'),JSON.stringify(manifest,null,2)+'\n')
  for (const [name,rows] of Object.entries(graph))
    writeFileSync(join(canon,name+'.jsonl'),rows.map((r:unknown)=>JSON.stringify(r)+'\n').join(''))
  writeView(dir)
  return manifest.counts
}
