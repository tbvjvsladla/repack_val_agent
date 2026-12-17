import { proposalRows, sectionReviews } from './proposal.ts'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { readCanon } from './analyze.ts'
import type { Context } from './commands.ts'
import { fingerprint, sourceLines, type GraphNode, type Edge, type Location } from './model.ts'
import { inScope, latestRoot, readScope, status, trackedPaths } from './store.ts'
import { page, response } from './response.ts'

type Canon = ReturnType<typeof readCanon>
export type Relation = Omit<Edge, 'kind'> & { kind: string, layer?: 'proposal', stale?: boolean }

function overlaps(a: Location, b: Location) {
  return a.path === b.path && a.start <= b.end && b.start <= a.end
}

export function resolvePoint(nodes: GraphNode[], point: string) {
  const exact = nodes.find(n => n.id === point)
  if (exact) return { starts: [exact], range: undefined }
  const match = /^(.+):(\d+)(?:-(\d+))?$/.exec(point)
  if (!match) throw new Error('Unknown node or location: ' + point)
  const range = { path: match[1], start: Number(match[2]), end: Number(match[3] ?? match[2]) }
  if (!Number.isSafeInteger(range.end) || range.start < 1 || range.end < range.start)
    throw new Error('Invalid line range')
  const candidates = nodes.filter(n => overlaps(n, range))
  const sections = candidates.filter(n => n.kind === 'sec')
  if (sections.length) return { starts: sections, range }
  const symbols = candidates.filter(n => n.kind === 'sym')
  const inner = symbols.sort((a,b) => (a.end-a.start) - (b.end-b.start) ||
    a.start - b.start || b.id.split('.').length - a.id.split('.').length)[0]
  const node = inner ?? candidates.find(n => n.kind === 'file')
  if (!node) throw new Error('Location outside canon: ' + point)
  return { starts: [node], range }
}

export function sources(dir: string, graph: Canon, target: string) {
  const root = latestRoot(dir)
  const accepts = inScope(readScope(dir, target))
  let tracked = new Set<string>()
  if (root) {
    try {
      tracked = new Set(trackedPaths(root))
    } catch {
      // No current index: return stale metadata without exposing source.
    }
  }
  const hashes = new Map(graph.manifest.files.map(f => [f.path, f.fingerprint]))
  const cache = new Map<string, { stale: boolean, lines?: string[] }>()
  function read(path: string) {
    if (!root || !tracked.has(path) || !hashes.has(path) || !accepts(path)) return { stale: true }
    const full = resolve(root, path)
    try {
      if (realpathSync(full) !== full || !lstatSync(full).isFile()) return { stale: true }
      const bytes = readFileSync(full)
      return { stale: fingerprint(bytes) !== hashes.get(path), lines: sourceLines(bytes.toString()) }
    } catch {
      return { stale: true }
    }
  }
  return (node: GraphNode, withText = false) => {
    const {path, start, end, id, name, kind} = node
    if (!cache.has(path)) cache.set(path, read(path))
    const { stale, lines } = cache.get(path)!
    return { id, name, kind, path, start, end, stale,
      ...(withText ? { text: lines?.slice(start - 1, kind === 'file' ? undefined : end).join('') ?? null } : {}) }
  }
}

function traverse(ctx: Context, graph: Canon, proposals: Relation[]) {
  const { args, name } = ctx
  const { starts, range } = resolvePoint(graph.nodes, String(args.point))
  const depth = name === 'neighbors' ? 1 : Number(args.depth ?? 2)
  const adjacent = new Map<string, Relation[]>()
  function add(id: string, edge: Relation) {
    if (!adjacent.has(id)) adjacent.set(id, [])
    adjacent.get(id)!.push(edge)
  }
  const code = args.edge === 'mentions-code' ? new Set(graph.nodes.filter(n => n.kind === 'sym' || n.detail === 'module').map(n => n.id)) : null
  for (const edge of [...graph.edges, ...proposals]) {
    if (name === 'bundle' && edge.kind === 'contains') continue
    if (code ? edge.kind !== 'mentions' || !code.has(edge.to) : args.edge && args.edge !== edge.kind) continue
    if (args.direction !== 'in') add(edge.from, edge)
    if (args.direction !== 'out') add(edge.to, edge)
  }
  const queue = starts.map(n => ({ id: n.id, distance: 0 }))
  const visited = new Set(starts.map(n => n.id))
  const seen = new Set<Relation>()
  const rows: Relation[] = []
  let excluded_proposals = 0
  for (const {id, distance} of queue) {
    if (distance >= depth) break
    for (const edge of adjacent.get(id) ?? []) {
      if (seen.has(edge)) continue
      if (!distance && range && starts[0].kind === 'sec' && !overlaps(range, edge.evidence)) continue
      seen.add(edge)
      if (edge.layer === 'proposal' && !args['include-proposals']) {
        excluded_proposals++
        continue
      }
      rows.push(edge)
      const other = edge.from === id ? edge.to : edge.from
      if (!visited.has(other)) {
        visited.add(other)
        queue.push({ id: other, distance: distance + 1 })
      }
    }
  }
  const start_range_used = range && range.path + ':' + range.start + '-' + range.end
  return { rows, excluded_proposals, start_range_used }
}

export function query(ctx: Context) {
  const {dir, args, name} = ctx
  const {state, next} = status(ctx.store, args.target)
  if (['미설치','범위 설정 없음','정본 없음'].includes(state)) return response(state, [], {next})
  const graph = readCanon(dir!)
  const {nodes, manifest} = graph
  const describe = sources(dir!, graph, args.target!)
  const withText = Boolean(args['with-text'])
  const extra = { unresolved: graph.unresolved.filter(e => ['calls','references'].includes(e.kind)).length }
  if (name === 'unlinked') {
    const rows = nodes.filter(n => n.unlinked && (!args.reason || n.unlinked === args.reason))
    return page(args, state, rows, extra, n => ({ ...describe(n, withText), reason: n.unlinked }))
  }
  if (name === 'find') {
    const needle = String(args.query)
    const rows = nodes.filter(n => (!args.kind || n.kind === args.kind) && (args.text
      ? describe(n, true).text?.includes(needle)
      : n.name.includes(needle) || n.path.includes(needle)))
    return page(args, state, rows, extra, n => describe(n, withText))
  }
  const byId = new Map(nodes.map(n => [n.id,n]))
  const proposals = proposalRows(dir!, byId)
  if (name === 'overview' || name === 'queue') {
    const { sections, reviews, missing } = sectionReviews(dir!, byId, proposals)
    if (name === 'overview') return page(args, state, [{ ...manifest.counts, reviews,
      missing_reviews: missing.map(section => ({section, status:'끝점 없음'})) }], extra)
    const edges = Map.groupBy(graph.edges, e => e.from)
    const rank = (node: GraphNode) => node.unlinked ? 0 :
      edges.get(node.id)?.every(e => e.provenance === 'name-match') ? 1 : 2
    const pending = sections.filter(s => s.status !== '검토 완료' && (!args['entry-only'] || s.node.entry))
    pending.sort((a,b) => rank(a.node) - rank(b.node))
    return page(args, state, pending, extra, ({node,status,mark}) =>
      ({ ...describe(node, withText), status, entry: node.entry, mark, reason: node.unlinked }))
  }
  if (name === 'proposals') {
    const rows = proposals.filter(p => (!args.type || p.type === args.type) &&
      (!args.section || p.from === args.section) && (!args.status || p.status === args.status) &&
      (!args['author-session'] || p.authors.some(a => a.session === args['author-session'])))
    return page(args, state, rows, extra, p => {
      const from = byId.get(p.from), to = byId.get(p.to)
      const source = from ? describe(from, withText) : null
      const target = to ? describe(to, withText) : null
      return { ...p, source, target, stale: p.stale || source?.stale || target?.stale }
    })
  }
  const {rows, ...stats} = traverse(ctx, graph, proposals.filter(p => !p.missing))
  return page(args, state, rows, {...extra, ...stats}, edge => {
    const source = describe(byId.get(edge.from)!, withText)
    const target = describe(byId.get(edge.to)!, withText)
    return { ...edge, source, target, layer: edge.layer ?? 'canon', stale: edge.stale || source.stale || target.stale }
  })
}
