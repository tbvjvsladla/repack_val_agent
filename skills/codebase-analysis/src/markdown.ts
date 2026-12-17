import { posix as paths } from 'node:path'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmTable } from 'micromark-extension-gfm-table'
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { frontmatter } from 'micromark-extension-frontmatter'
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter'
import type { Nodes } from 'mdast'
import { fileId, fingerprint, idAllocator, sourceLines, type Graph, type GraphNode, type Location } from './model.ts'

function plain(node: Nodes): string {
  if ('children' in node) return node.children.map(plain).join('')
  if ('alt' in node) return node.alt ?? ''
  return 'value' in node ? node.value : ''
}

function ancestors(path: string) {
  const result = []
  for (let d = paths.dirname(path); d !== '.'; d = paths.dirname(d)) result.push(d)
  return [...result, '.']
}

export function instructions(graph: Graph, start: string[], tracked: string[], read: (path: string) => string) {
  const allocate = idAllocator()
  const files = new Map(graph.nodes.filter(n => n.kind === 'file').map(n => [n.path, n]))
  const symbols = Map.groupBy(graph.nodes.filter(n => n.kind === 'sym'), n => n.name)
  const all = new Set(tracked)
  const directories = new Set(tracked.flatMap(ancestors))
  const extensions = new Set(tracked.map(p => paths.extname(p)).filter(Boolean))
  const pending = new Set(start)
  for (const path of pending) {
    const text = read(path)
    const lines = sourceLines(text)
    files.get(path)!.detail = 'instruction_file'
    const doc = paths.dirname(path)
    const skill = ancestors(path).find(d => all.has(paths.join(d, 'SKILL.md'))) ?? '.'
    const tree = fromMarkdown(text, {
      extensions: [gfmTable(), frontmatter(['yaml'])],
      mdastExtensions: [gfmTableFromMarkdown(), frontmatterFromMarkdown(['yaml'])],
    })
    const stack: { depth: number, title: string }[] = []
    let section: GraphNode | undefined
    let preamble = 1
    let marked = false, broken = false, linked = false
    const seen = new Map<string, string[]>()

    function finish(end: number) {
      if (!section) return
      section.end = end
      section.fingerprint = fingerprint(lines.slice(section.start - 1, end).join(''))
      if (!linked) section.unlinked = broken ? '끊긴 참조' : marked ? '저장소 밖 표기만' : '참조 없음'
    }
    function begin(headings: string[], line: number) {
      finish(line - 1)
      section = { ...allocate('sec', path, headings), path, kind: 'sec', detail: 'section', headings,
        name: headings.at(-1)!, start: line, end: line, fingerprint: '', entry: start.includes(path) }
      graph.nodes.push(section)
      marked = broken = linked = false
      seen.clear()
    }
    function mention(provenance: string, evidence: Location, quote: string, targets: GraphNode[], reason?: 'broken' | 'out_of_scope') {
      const from = section!.id
      const kind = 'mentions' as const
      if (targets.length !== 1) {
        broken ||= reason === 'broken'
        if (targets.length || reason)
          graph.unresolved.push({ from, kind, provenance, evidence, quotes: [quote], reason: reason ?? 'unresolved' })
        return
      }
      const [target] = targets
      const key = JSON.stringify([target.id, provenance, evidence])
      const quotes = seen.get(key)
      if (quotes) {
        if (!quotes.includes(quote)) quotes.push(quote)
        return
      }
      const edge = { from, to: target.id, kind, provenance, evidence, quotes: [quote] }
      graph.edges.push(edge)
      seen.set(key, edge.quotes)
      if (target.kind === 'file' && /\.(md|markdown)$/i.test(target.path)) pending.add(target.path)
      else if (target.kind === 'sym' || target.detail === 'module') linked = true
    }
    function resolve(raw: string, rule: string, evidence: Location, quote: string) {
      let p = raw.replace(/#.*$/, '').replace(/:\d+(?:-\d+)?$/, '')
      if (rule !== 'link') {
        const prefix = p.match(/^<[^<>/]+>\//)
        if (prefix) {
          p = p.slice(prefix[0].length)
          rule = 'placeholder'
        }
        if (/[*{|<>]|\.\.\./.test(p)) return
        if (!prefix && !p.includes('/') && !extensions.has(paths.extname(p))) return
      }
      if (!p || /^(?:[a-z][a-z\d+.-]*:|[/~]|\$\w)/i.test(p) || p.endsWith('/')) return
      const bases = rule === 'link' ? [doc] : rule === 'placeholder' ? [skill, doc, '.'] : [doc, skill, '.']
      const candidates = [...new Set(bases.map(b => paths.join(b, p)))].filter(x => !/^\.\.(\/|$)/.test(x))
      const targets = candidates.flatMap(c => files.get(c) ?? [])
      if (targets.length) mention(rule, evidence, quote, targets)
      else if (rule !== 'command-path' && candidates.length) {
        if (candidates.some(c => all.has(c))) mention(rule, evidence, quote, [], 'out_of_scope')
        else if (paths.basename(p).includes('.') && !candidates.some(c => directories.has(c)))
          mention(rule, evidence, quote, [], 'broken')
      }
    }
    function tokens(value: string, evidence: Location, inline: boolean, raw = value) {
      const parts = value.match(/(?:<[^>]*>|[^\s<]|<(?![^>]*>))+/g) ?? []
      for (const token of parts) {
        const p = token.replace(/^['"(),;]+|['"(),;]+$/g, '')
        resolve(p, inline && parts.length === 1 ? 'path' : 'command-path', evidence, raw.includes(token) ? token : raw)
      }
      if (inline && /^[A-Za-z_]\w*(?:\(\))?$/.test(value))
        mention('name-match', evidence, raw.includes(value) ? value : raw, symbols.get(value.replace(/\(\)$/, '')) ?? [])
    }
    function walk(node: Nodes, block?: Location) {
      const { start, end } = node.position!
      const loc = { path, start: start.line, end: end.line }
      if (node.type === 'yaml') {
        begin(['(frontmatter)'], start.line)
        finish(end.line)
        preamble = end.line + 1
        section = undefined
        return
      }
      if (node.type === 'heading') {
        while (stack.length && stack.at(-1)!.depth >= node.depth) stack.pop()
        stack.push({ depth: node.depth, title: plain(node) })
        begin(stack.map(h => h.title), start.line)
      }
      if (!section) begin(['(preamble)'], preamble)
      if (['paragraph', 'tableRow', 'heading'].includes(node.type)) block = loc
      if (node.type === 'link' || node.type === 'image') {
        marked = true
        resolve(node.url, 'link', block ?? loc, text.slice(start.offset, end.offset))
      } else if (node.type === 'inlineCode') {
        marked = true
        tokens(node.value, block ?? loc, true, text.slice(start.offset, end.offset))
      } else if (node.type === 'code' && /^(?:`{3,}|~{3,})/.test(text.slice(start.offset, end.offset))) {
        marked = true
        if (node.value) node.value.split(/\r?\n/).forEach((line, i) => {
          const row = start.line + 1 + i
          tokens(line, { path, start: row, end: row }, false)
        })
      }
      if ('children' in node) for (const child of node.children) walk(child, block)
    }
    for (const node of tree.children) walk(node)
    finish(lines.length)
  }
}
