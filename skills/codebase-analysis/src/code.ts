import { posix as paths } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Parser, Language, type Node } from 'web-tree-sitter'
import { fileId, fingerprint, idAllocator, sourceLines, type Graph, type Location } from './model.ts'

const languages = new Map([
  ['.py', 'python'], ['.pyi', 'python'], ['.rs', 'rust'], ['.tsx', 'tsx'],
  ...['ts','mts','cts'].map(x => ['.' + x, 'typescript'] as const),
  ...['js','jsx','mjs','cjs'].map(x => ['.' + x, 'javascript'] as const),
])
const grammars = new Map<string, Promise<Language>>()
async function grammar(name: string) {
  if (!grammars.has(name)) {
    const pkg = name === 'tsx' ? 'typescript' : name
    const wasm = new URL('../node_modules/tree-sitter-' + pkg + '/tree-sitter-' + name + '.wasm', import.meta.url)
    grammars.set(name, Language.load(fileURLToPath(wasm)))
  }
  return grammars.get(name)!
}

const definitions = new Map(Object.entries({
  function_definition: 'function', function_declaration: 'function', generator_function_declaration: 'function',
  function_item: 'function', function_signature_item: 'method', method_definition: 'method',
  method_signature: 'method', abstract_method_signature: 'method', class_definition: 'class',
  class_declaration: 'class', abstract_class_declaration: 'class', interface_declaration: 'interface',
  type_alias_declaration: 'type_alias', enum_declaration: 'enum', struct_item: 'struct', enum_item: 'enum',
  trait_item: 'trait', type_item: 'type_alias', const_item: 'constant', static_item: 'variable',
}))
type Binding = { local: string, original?: string, file: string }
type Use = { from: string, evidence: Location, name: string, base?: string, kind: 'calls'|'references', scopes: string[], owner?: string }
const field = (node: Node, key: string) => node.childForFieldName(key)
const children = (node: Node) => node.namedChildren.filter((n): n is Node => !!n)
const qualified = (path: string, chain: string[]) => fileId(path) + '#' + chain.join('.')

function moduleFiles(path: string, lang: string, spec: string) {
  const dir = paths.dirname(path)
  if (lang === 'python') {
    const dots = spec.match(/^\.+/)?.[0].length ?? 0
    const rest = spec.slice(dots).replaceAll('.', '/')
    const bases = dots ? [paths.join(dir, '../'.repeat(dots - 1), rest)] : [rest, paths.join(dir, rest)]
    return bases.flatMap(p => [p + '.py', paths.join(p, '__init__.py')])
  }
  if (lang === 'rust') {
    const root = path.includes('src/') ? path.slice(0, path.lastIndexOf('src/') + 3) : '.'
    const p = paths.join(spec.startsWith('crate::') ? root : dir,
      spec.replace(/^(crate|self)::/, '').replaceAll('super::', '../').replaceAll('::','/'))
    return [p + '.rs', paths.join(p, 'mod.rs')]
  }
  const p = paths.join(dir, spec)
  const exts = ['ts','tsx','js','jsx','mts','cts','mjs','cjs']
  return [p, ...exts.flatMap(e => [p + '.' + e, p + '/index.' + e]),
    ...(/\.js$/.test(p) ? [p.slice(0,-3) + '.ts', p.slice(0,-3) + '.tsx'] : [])]
}

export async function extractCode(graph: Graph, read: (path: string) => string) {
  await Parser.init()
  const files = new Set(graph.nodes.map(n => n.path))
  const allocate = idAllocator()
  const hidden = new Set<string>()
  const names = new Set<string>()
  const symbols = new Map<string, string[]>()
  const uses: Use[] = []
  const bindings = new Map<string, Binding[]>()
  const defaults = new Map<string, string>()
  for (const path of files) {
    const lang = languages.get(paths.extname(path))
    if (!lang) continue
    const parser = new Parser()
    parser.setLanguage(await grammar(lang))
    const text = read(path)
    const lines = sourceLines(text)
    const tree = parser.parse(text)
    if (!tree) throw new Error('Cannot parse ' + path)
    const file = fileId(path)
    const imports: Binding[] = []
    bindings.set(path, imports)
    function loc(n: Node) { return { path, start: n.startPosition.row + 1, end: n.endPosition.row + 1 } }
    function load(n: Node, spec: string, local?: string, original?: string) {
      const found = [...new Set(moduleFiles(path, lang!, spec).filter(p => files.has(p)))]
      if (found.length !== 1 || !spec) return false
      const [to] = found
      graph.edges.push({ from: file, to: fileId(to), kind: 'imports', provenance: 'import', evidence: loc(n), quotes: [spec] })
      if (local) imports.push({ local, original, file: to })
      return true
    }
    function pythonImport(n: Node) {
      const mod = field(n, 'module_name')?.text
      for (const item of n.childrenForFieldName('name')) {
        if (!item) continue
        const name = field(item, 'name')?.text ?? item.text
        const local = field(item, 'alias')?.text ?? name
        if (!mod) load(n, name, local)
        else {
          const full = mod + (mod.endsWith('.') ? '' : '.') + name
          const sub = moduleFiles(path, lang!, full).filter(p => files.has(p))
          if (sub.length === 1) {
            imports.push({ local, file: sub[0] })
            graph.edges.push({ from: file, to: fileId(sub[0]), kind: 'imports', provenance: 'import', evidence: loc(n), quotes: [mod, name] })
          } else load(n, mod, local, name)
        }
      }
    }
    function jsImport(n: Node, source: Node, clause?: Node) {
      const spec = source.text.slice(1,-1)
      if (!load(n, spec) || !clause) return
      const to = graph.edges.at(-1)!.to.slice(5)
      function bind(part: Node) {
        if (part.type === 'namespace_import') imports.push({ local: part.lastNamedChild!.text, file: to })
        else if (part.type === 'identifier') imports.push({ local: part.text, file: to, original: 'default' })
        else if (['import_specifier','pair_pattern','shorthand_property_identifier_pattern'].includes(part.type)) {
          const original = field(part,'name')?.text ?? field(part,'key')?.text ?? part.text
          imports.push({ local: field(part,'alias')?.text ?? field(part,'value')?.text ?? original, original, file: to })
        } else children(part).forEach(bind)
      }
      if (clause.type === 'identifier') imports.push({ local: clause.text, file: to })
      else bind(clause)
    }
    function rustUse(n: Node, part: Node, prefix = '') {
      if (part.type === 'scoped_use_list' && field(part,'path') && field(part,'list')) {
        rustUse(n, field(part,'list')!, prefix + field(part,'path')!.text + '::')
      } else if (part.type === 'use_list') {
        for (const item of children(part)) rustUse(n, item, prefix)
      } else {
        const spec = prefix + (part.type === 'use_as_clause' ? field(part,'path')?.text ?? '' : part.text)
        const pieces = spec.split('::')
        const name = pieces.pop()!
        const local = field(part,'alias')?.text ?? name
        const module = pieces.join('::')
        if (spec.includes('{') || !n.text.includes(spec)) {
          if (module && n.text.includes(module)) load(n, module, local, name)
        } else if (!load(n, spec, local) && module) load(n, module, local, name)
      }
    }
    function visit(n: Node, chain: string[], from: string, owner?: string, top = false) {
      const type = n.type
      if (type === 'import_statement' || type === 'import_from_statement') {
        if (lang === 'python') pythonImport(n)
        else if (field(n,'source')) jsImport(n, field(n,'source')!, children(n).find(c => c.type === 'import_clause'))
        return
      }
      if (type === 'use_declaration' && field(n,'argument')) return rustUse(n, field(n,'argument')!)
      if (type === 'mod_item' && !field(n,'body') && field(n,'name')) return void load(n, field(n,'name')!.text, field(n,'name')!.text)
      if (type === 'call_expression' && field(n,'function')?.text === 'require') {
        const source = field(n,'arguments')?.firstNamedChild
        if (source?.type === 'string') return jsImport(n, source, n.parent && field(n.parent,'name') || undefined)
      }
      if (type === 'impl_item') {
        const cls = field(n,'type')?.text.split('<')[0]
        const body = field(n,'body')
        if (cls && body) visit(body, [cls], file, cls)
        return
      }
      let detail = definitions.get(type)
      let name = field(n,'name')
      if (type === 'method_definition' && n.parent?.type === 'object') detail = undefined
      if (type === 'variable_declarator' || type === 'assignment') {
        name = field(n, type === 'assignment' ? 'left' : 'name')
        const value = field(n, 'value')
        if (top && name?.type === 'identifier' && !(value?.type === 'call_expression' && field(value,'function')?.text === 'require'))
          detail = n.parent?.firstChild?.type === 'const' || (lang === 'python' && /^[A-Z_]+$/.test(name.text)) ? 'constant' : 'variable'
      }
      if (!top && !detail && (type === 'assignment' || type === 'variable_declarator' || type === 'let_declaration')) {
        const local = name ?? field(n,'pattern')
        if (local?.type === 'identifier') hidden.add(qualified(path, [...chain, local.text]))
      }
      if (detail && name && !name.type.includes('computed')) {
        if (owner && chain.at(-1) === owner && detail === 'function') detail = 'method'
        chain = [...chain, name.text]
        const { id } = allocate('sym', path, chain)
        const location = loc(n)
        graph.nodes.push({ id, kind: 'sym', name: name.text, detail, ...location,
          fingerprint: fingerprint(lines.slice(location.start - 1, location.end).join('')) })
        names.add(name.text)
        const key = qualified(path, chain)
        if (!symbols.has(key)) symbols.set(key, [])
        symbols.get(key)!.push(id)
        if (n.parent?.type === 'export_statement' && n.parent.children.some(c => c?.type === 'default')) defaults.set(path, name.text)
        graph.edges.push({ from: file, to: id, kind: 'contains', provenance: 'syntax', evidence: loc(name), quotes: [name.text] })
        if (['class','trait','interface','struct'].includes(detail)) owner = name.text
        from = id
      }
      if (type === 'parameters' || type === 'formal_parameters') {
        for (const param of children(n)) {
          const local = field(param,'pattern') ?? field(param,'name') ?? (param.type === 'typed_parameter' ? param.firstNamedChild : param)
          if (local?.type === 'identifier') hidden.add(qualified(path,[...chain,local.text]))
        }
        return
      }
      if (['type','type_annotation','type_arguments','type_parameters',
        'type_identifier','type_alias_declaration','type_item','type_parameter','type_query','implements_clause',
        'object_pattern','array_pattern','pair_pattern','identifier_pattern','string','comment'].includes(type)) return
      const member = ['member_expression','attribute','field_expression','scoped_identifier'].includes(type)
      if (member || type === 'identifier' || type === 'shorthand_property_identifier') {
        const leaf = member ? n.lastNamedChild : n
        if (!leaf) return
        const parent = n.parent
        const call = parent && ['call','call_expression','new_expression'].includes(parent.type)
          && (field(parent,'function')?.id === n.id || field(parent,'constructor')?.id === n.id)
        uses.push({ from, evidence: loc(leaf), name: leaf.text, base: member ? n.firstNamedChild?.text : undefined,
          kind: call ? 'calls' : 'references', scopes: chain, owner })
        return
      }
      const propagate = top && ['module','program','source_file','export_statement','lexical_declaration',
        'variable_declaration','expression_statement','decorated_definition'].includes(type)
      const skip = new Set(['name','pattern','type','key','alias'].map(k => field(n,k)?.id))
      if (type === 'assignment' || type === 'assignment_expression') skip.add(field(n,'left')?.id)
      for (const c of children(n)) if (!skip.has(c.id)) visit(c, chain, from, owner, propagate)
    }
    try { visit(tree.rootNode, [], file, undefined, true) }
    finally { tree.delete(); parser.delete() }
  }
  const contains = new Map(graph.edges.filter(e => e.kind === 'contains').map(e => [e.to,e]))
  for (const [key, ids] of symbols) {
    if (!key.slice(key.lastIndexOf('#')).includes('.')) continue
    const parents = symbols.get(key.slice(0,key.lastIndexOf('.')))
    if (parents?.length !== 1) continue
    for (const id of ids) {
      const item = contains.get(id)!
      graph.edges.push({ ...item, from: parents[0] })
    }
  }
  for (const { from, evidence, name, kind, scopes, base, owner } of uses) {
    const path = evidence.path
    let ids: string[] = []
    let provenance = 'scope'
    let shadowed = false
    if (base && ['self','this','Self'].includes(base) && owner) {
      ids = symbols.get(qualified(path, [...scopes.slice(0,scopes.lastIndexOf(owner) + 1), name])) ?? []
    } else if (!base) {
      for (let i = scopes.length; i >= 0 && !ids.length; i--) {
        const key = qualified(path, [...scopes.slice(0,i), name])
        if (hidden.has(key)) {
          shadowed = true
          break
        }
        ids = symbols.get(key) ?? []
      }
    }
    if (!ids.length && !shadowed) {
      provenance = 'import'
      for (const b of bindings.get(path)!) {
        if (base ? b.local !== base || b.original : b.local !== name || !b.original) continue
        const original = b.original === 'default' ? defaults.get(b.file) ?? name : b.original ?? name
        ids.push(...symbols.get(qualified(b.file, [original])) ?? [])
      }
      ids = [...new Set(ids)]
    }
    const edge = { from, evidence, kind, provenance, quotes: [name] }
    if (ids.length === 1) graph.edges.push({ ...edge, to: ids[0] })
    else if (ids.length || names.has(name)) graph.unresolved.push({ ...edge, reason: 'unresolved' })
  }
}

export function isCode(path: string) { return languages.has(paths.extname(path)) }
