import { appendFileSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readCanon, readRows } from './analyze.ts'
import type { Context } from './commands.ts'
import type { Author, GraphNode, Location } from './model.ts'
import { response } from './response.ts'
import { targetDir } from './store.ts'

const types = ['governs', 'implemented-by', 'invokes', 'verified-by', 'describes']
type RecordInfo = { author: Author, time: string }
type Endpoints = { fromFingerprint: string, toFingerprint: string }
type Proposal = RecordInfo & Endpoints & {
  event: 'propose', id: string, from: string, to: string, type: string,
  evidence: Location, rationale?: string
}
type Confirmation = RecordInfo & { event: 'confirm' | 'reconfirm', id: string, by: string } & Partial<Endpoints>
type Review = RecordInfo & { event: 'review complete' | 'review none', section: string, fingerprint: string, reason?: string }
type Current = Proposal & { authors: Author[], confirmation?: Confirmation }

function log(dir: string, file: 'reviews' | 'proposals') {
  const path = join(dir, 'proposals', file + '.jsonl')
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Invalid event file: ' + file)
  return {
    read<T>() { return info ? readRows<T>(path) : [] },
    append(event: Proposal | Confirmation | Review) {
      mkdirSync(join(dir, 'proposals'), { recursive: true })
      appendFileSync(path, JSON.stringify(event) + '\n')
    },
  }
}

function currentProposals(dir: string) {
  const current = new Map<string, Current>()
  for (const e of log(dir, 'proposals').read<Proposal | Confirmation>()) {
    const p = current.get(e.id)
    if (e.event === 'propose') {
      if (!p) current.set(e.id, { ...e, authors: [e.author] })
      else if (!p.authors.some(a => a.session === e.author.session && a.model === e.author.model && a.harness === e.author.harness))
        p.authors.push(e.author)
    } else {
      if (!p) throw new Error('Confirmation without proposal')
      p.confirmation = e
      if (e.event === 'reconfirm') {
        p.fromFingerprint = e.fromFingerprint!
        p.toFingerprint = e.toFingerprint!
      }
    }
  }
  return current
}

export function proposalRows(dir: string, nodes: Map<string,GraphNode>) {
  const current = [...currentProposals(dir).values()]
  const pair = (p: Proposal) => JSON.stringify([p.from,p.to])
  const groups = Map.groupBy(current, pair)
  return current.map(p => {
    const source = nodes.get(p.from)
    const target = nodes.get(p.to)
    const missing = !source || !target
    const stale = missing || source.fingerprint !== p.fromFingerprint || target.fingerprint !== p.toFingerprint
    const status = missing ? '끝점 없음' : stale ? '낡음' : p.confirmation ? '확인됨' : '제안됨'
    return { ...p, kind: p.type, layer: 'proposal' as const, provenance: 'agent', quotes: [],
      status, stale, missing, multiple_types: groups.get(pair(p))!.length > 1 }
  })
}

export function sectionReviews(dir: string, nodes: Map<string,GraphNode>, proposals: Proposal[]) {
  const marks = new Map(log(dir, 'reviews').read<Review>().map(r => [r.section,r]))
  const outgoing = new Set(proposals.map(p => p.from))
  const reviews = { '미검토': 0, '검토 중': 0, '검토 완료': 0, '낡음': 0 }
  const sections = []
  for (const node of nodes.values()) {
    if (node.kind !== 'sec') continue
    const mark = marks.get(node.id)
    const status = mark && mark.fingerprint !== node.fingerprint ? '낡음'
      : mark && (mark.event === 'review none' || outgoing.has(node.id)) ? '검토 완료'
      : outgoing.has(node.id) ? '검토 중' : '미검토'
    reviews[status]++
    sections.push({ node, mark, status })
  }
  const missing = [...marks.keys()].filter(id => !nodes.has(id))
  return { sections, reviews, missing }
}

function section(nodes: GraphNode[], ref: string) {
  const point = /^(.+):(\d+)$/.exec(ref)
  const node = nodes.find(n => n.id === ref) ?? (point && nodes.find(n =>
    n.kind === 'sec' && n.path === point[1] && n.start <= Number(point[2]) && n.end >= Number(point[2])))
  if (node?.kind !== 'sec') throw new Error('Unknown section: ' + ref)
  return node
}

function codeNode(nodes: GraphNode[], ref: string) {
  const exact = nodes.find(n => n.id === ref)
  const matches = exact ? [exact] : nodes.filter(n =>
    n.kind === 'file' && n.path === ref ||
    n.kind === 'sym' && (n.id === 'sym:' + ref || n.path + '#' + n.name === ref))
  const [node] = matches
  if (matches.length !== 1 || !(node.kind === 'sym' || node.detail === 'module'))
    throw new Error('Unknown or ambiguous code node: ' + ref)
  return node
}

export function writeProposal(ctx: Context) {
  const { name, args } = ctx
  const id = String(args.id)
  const target = args.target ?? id.split(':')[0]
  const dir = targetDir(ctx.store, target)
  const {nodes} = readCanon(dir)
  const info = { author: ctx.author!, time: new Date().toISOString() }
  if (name === 'propose') {
    const from = section(nodes, String(args.from))
    const to = codeNode(nodes, String(args.to))
    const type = String(args.type)
    if (!types.includes(type)) throw new Error('Unknown proposal type')
    const match = /^(.+):(\d+)-(\d+)$/.exec(String(args.evidence))
    const start = Number(match?.[2]), end = Number(match?.[3])
    if (!match || match[1] !== from.path || start < from.start || end < start || end > from.end)
      throw new Error('Expected evidence path:start-end within source section')
    const key = JSON.stringify([from.id, to.id, type])
    const id = target + ':' + Buffer.from(key).toString('base64url')
    log(dir, 'proposals').append({ ...info, event: name, id, type, from: from.id, to: to.id,
      evidence: { path: from.path, start, end }, rationale: args.rationale as string | undefined,
      fromFingerprint: from.fingerprint, toFingerprint: to.fingerprint })
    return response('제안 기록됨', [{id}])
  }
  const current = currentProposals(dir)
  if (name === 'review complete' || name === 'review none') {
    const from = section(nodes, String(args.section))
    if (name === 'review complete' && ![...current.values()].some(p => p.from === from.id))
      throw new Error('No outgoing proposals. Use review none --reason instead')
    log(dir, 'reviews').append({ ...info, event: name, section: from.id, fingerprint: from.fingerprint,
      reason: args.reason as string | undefined })
    return response('검토 완료', [{section: from.id}])
  }
  const p = current.get(id)
  if (!p) throw new Error('Unknown proposal')
  const endpoints = name === 'reconfirm' ? {
    fromFingerprint: section(nodes, p.from).fingerprint, toFingerprint: codeNode(nodes, p.to).fingerprint,
  } : {}
  log(dir, 'proposals').append({ ...info, ...endpoints, event: name === 'confirm' ? 'confirm' : 'reconfirm',
    id, by: String(args.by) })
  return response('확인 기록됨', [{id}])
}
