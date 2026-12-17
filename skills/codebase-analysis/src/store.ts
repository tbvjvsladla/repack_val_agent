import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fingerprint, type Scope, type Manifest } from './model.ts'

export function readJson(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function targetDir(store: string, target: string) {
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(target) || target === 'README.md')
    throw new Error('Invalid target')
  const dir = join(store, target)
  for (const child of ['', 'scope.json', 'canon', 'view', 'proposals', 'runs']) {
    if (lstatSync(join(dir, child), { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Unexpected symlink in target: ' + child)
  }
  return dir
}

export function init(store: string) {
  mkdirSync(store, { recursive: true })
  for (const file of ['.gitignore', 'README.md']) {
    const dest = join(store, file)
    if (!lstatSync(dest, { throwIfNoEntry: false })) {
      writeFileSync(dest, readFileSync(new URL('../assets/store/' + file, import.meta.url)), { flag: 'wx' })
    }
  }
}

function validPath(p: unknown) {
  return typeof p === 'string' && !/[\\\0]/.test(p) && !/^[A-Za-z]:/.test(p)
    && p.split('/').every(part => part && part !== '.' && part !== '..')
}

export function validateScope(raw: Scope, target: string): Scope {
  if (raw?.schema_version !== 1 || raw.target !== target) throw new Error('Scope version or target mismatch')
  for (const list of [raw.start, raw.include, raw.exclude]) {
    if (!Array.isArray(list) || !list.every(validPath)) throw new Error('Invalid relative scope paths')
  }
  if (!raw.start.length || !raw.include.length) throw new Error('Missing start or include')
  return { schema_version: 1, target, start: raw.start, include: raw.include, exclude: raw.exclude }
}

export function readScope(dir: string, target: string) {
  return validateScope(readJson(join(dir, 'scope.json')), target)
}

// Match dotfiles too. ** spans directories and * stays in one path component.
function glob(pattern: string) {
  const pieces = pattern.split('/').map((part, i, parts) => {
    if (part === '**') return i === parts.length - 1 ? '.*' : '(?:[^/]+/)*'
    return part.split('*').map(s => RegExp.escape(s)).join('[^/]*') + (i < parts.length - 1 ? '/' : '')
  })
  return new RegExp('^' + pieces.join('') + '$', 's')
}

export function inScope(scope: Scope) {
  const include = scope.include.map(glob)
  const exclude = scope.exclude.map(glob)
  return (path: string) => validPath(path) && include.some(r => r.test(path)) && !exclude.some(r => r.test(path))
}

// These Git reads take no input. Some sandboxes deny creation of the stdin pipe.
export function readGit(root: string, ...args: string[]) {
  const result = spawnSync('git', ['-C', root, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    // rev-parse --verify --quiet returns 1 before the first commit.
    if (result.status === 1 && args[0] === 'rev-parse' && args.includes('--quiet')) return ''
    throw new Error('git ' + args[0] + ' failed: ' + (result.stderr.trim() || result.signal || result.status))
  }
  return result.stdout
}

export function trackedPaths(root: string) {
  return readGit(root, 'ls-files', '-z', '--cached', '--deduplicate').split('\0').filter(Boolean).sort()
}

export function inputs(root: string, store: string, scope: Scope) {
  const tracked = trackedPaths(root)
  const accepts = inScope(scope)
  const base = realpathSync(root)
  const storage = realpathSync(store)
  const files = tracked.filter(path => {
    const full = resolve(base, path)
    const rel = relative(storage, full)
    if (rel !== '..' && !rel.startsWith('../')) return false
    if (!accepts(path)) return false
    if (!lstatSync(full).isFile() || realpathSync(full) !== full) throw new Error('Invalid input: ' + path)
    return true
  })
  for (const path of scope.start) {
    if (!files.includes(path)) throw new Error('Missing start file in scope: ' + path)
  }
  return { tracked, files }
}

export function latestRoot(dir: string): string | undefined {
  const runs = join(dir, 'runs')
  if (!existsSync(runs)) return
  const last = readdirSync(runs).filter(x => /^\d+\.json$/.test(x))
    .sort((a, b) => parseInt(b) - parseInt(a))[0]
  if (last) return readJson(join(runs, last)).root
}

export function status(store: string, target?: string): { state: string, next: string, targets?: string[], detail?: string } {
  if (!existsSync(join(store, '.gitignore')) || !existsSync(join(store, 'README.md')))
    return { state: '미설치', next: 'init' }
  if (!target) {
    const targets = readdirSync(store, { withFileTypes: true })
      .filter(d => d.isDirectory() && existsSync(join(store, d.name, 'scope.json'))).map(d => d.name).sort()
    if (!targets.length) return { state: '범위 설정 없음', targets, next: 'scope set --target T --file F' }
    const states = targets.map(t => status(store, t))
    return { ...(states.find(s => s.state !== '준비됨') ?? states[0]), targets }
  }
  const dir = targetDir(store, target)
  if (!existsSync(join(dir, 'scope.json'))) return { state: '범위 설정 없음', next: 'scope set --target ' + target + ' --file F' }
  const next = 'analyze --target ' + target + ' --root ROOT'
  const canon = join(dir, 'canon')
  if (['manifest.json', 'nodes.jsonl', 'edges.jsonl', 'unresolved.jsonl'].some(f => !existsSync(join(canon, f))))
    return { state: '정본 없음', next }
  const root = latestRoot(dir)
  if (!root || !existsSync(root)) return { state: '원본 없음', next }
  const manifest: Manifest = readJson(join(canon, 'manifest.json'))
  const scope = readScope(dir, target)
  if (manifest.schema_version !== 1 || !isDeepStrictEqual(scope, manifest.scope)) return { state: '낡음', next }
  try {
    const { files } = inputs(root, store, scope)
    if (files.length !== manifest.files.length || files.some((path, i) =>
      path !== manifest.files[i].path || fingerprint(readFileSync(join(root, path))) !== manifest.files[i].fingerprint))
      return { state: '낡음', next }
  } catch (error) {
    return { state: '원본 없음', next, detail: String(error) }
  }
  return { state: '준비됨', next: 'overview --target ' + target }
}
