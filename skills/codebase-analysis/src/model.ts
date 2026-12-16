import { createHash } from 'node:crypto'

export interface Scope {
  schema_version: 1
  target: string
  start: string[]
  include: string[]
  exclude: string[]
}
export interface Author { harness: string; model: string; session: string }
export interface Manifest {
  schema_version: 1
  scope: Scope
  files: { path: string; fingerprint: string }[]
  counts: Record<string, number>
}
export interface Location { path: string; start: number; end: number }
export interface GraphNode extends Location {
  id: string
  kind: 'file' | 'sym' | 'sec'
  name: string
  fingerprint: string
  entry?: boolean
  detail?: string
  headings?: string[]
  unlinked?: "끊긴 참조" | "저장소 밖 표기만" | "참조 없음"
  duplicate_heading?: boolean
}
export interface Edge {
  from: string
  to: string
  kind: 'contains' | 'imports' | 'calls' | 'references' | 'mentions'
  provenance: string
  evidence: Location
  quotes: string[]
}

export function fingerprint(content: string | Buffer) {
  return createHash('sha256').update(content).digest('hex')
}

export function fileId(path: string) { return 'file:' + path }

// Allocate in source order, including literal headings with a suffix such as "~2".
export function idAllocator() {
  const counts = new Map<string, number>()
  return (kind: 'sec' | 'sym', path: string, names: string[]) => {
    const base = kind + ':' + path + '#' + names.join(kind === 'sec' ? ' / ' : '.')
    let n = counts.get(base) ?? 0
    let id = base
    if (n) {
      do { id = base + '~' + (++n) } while (counts.has(id))
      counts.set(id, 1)
    }
    counts.set(base, n || 1)
    return { id, ...(kind === 'sec' && n ? { duplicate_heading: true } : {}) }
  }
}

export interface Unresolved extends Omit<Edge, 'to'> {
  reason: 'unresolved' | 'broken' | 'out_of_scope'
}
export interface Graph {
  nodes: GraphNode[]
  edges: Edge[]
  unresolved: Unresolved[]
}

export function sourceLines(text: string) {
  const lines = text.split(/(?<=\n)/)
  return lines.length ? lines : ['']
}
