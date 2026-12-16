import { writeProposal } from './proposal.ts'
import { query } from './query.ts'
import { response, page } from './response.ts'
export { response, render } from './response.ts'
import { analyze } from './analyze.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { init, readJson, readScope, status, targetDir, validateScope } from './store.ts'
import type { Author } from './model.ts'

type Field = 'string' | 'boolean' | 'array' | 'integer'
interface Command {
  write: boolean
  fields: Record<string, Field>
  required: string[]
  positional?: string
}

function command(write: boolean, required = '', optional = '', positional?: string): Command {
  const common = write ? 'author-harness author-model author-session' : 'with-text include-proposals cursor'
  const fields: Record<string, Field> = {}
  for (const key of ['project store format', common, required, optional].join(' ').split(/ +/).filter(Boolean)) {
    if (['with-text', 'include-proposals', 'text', 'entry-only'].includes(key)) fields[key] = 'boolean'
    else if (['start', 'include', 'exclude'].includes(key)) fields[key] = 'array'
    else if (['limit', 'depth'].includes(key)) fields[key] = 'integer'
    else fields[key] = 'string'
  }
  return { write, fields, required: required.split(' ').filter(Boolean), positional }
}

export const commands: Record<string, Command> = {
  init: command(true),
  'scope set': command(true, 'target', 'file start include exclude'),
  'scope show': command(false, 'target'),
  analyze: command(true, 'target root'),
  status: command(false, '', 'target'),
  overview: command(false, 'target'),
  find: command(false, 'target query', 'kind limit text', 'query'),
  neighbors: command(false, 'target point', 'edge direction limit', 'point'),
  bundle: command(false, 'target point', 'edge depth limit', 'point'),
  unlinked: command(false, 'target', 'reason limit'),
  proposals: command(false, 'target', 'type section status author-session limit'),
  queue: command(false, 'target', 'entry-only limit'),
  propose: command(true, 'target from to type evidence', 'rationale'),
  confirm: command(true, 'id by', '', 'id'),
  reconfirm: command(true, 'id by', '', 'id'),
  'review complete': command(true, 'target section'),
  'review none': command(true, 'target section reason'),
  verify: command(false, '', 'report'),
}

function definition(name: string) {
  if (!Object.hasOwn(commands, name)) throw new Error('Unknown command: ' + name)
  return commands[name]
}

export function parseCli(argv: string[]) {
  const n = ['review', 'scope'].includes(argv[0]) ? 2 : 1
  const name = argv.slice(0, n).join(' ')
  const { fields, positional } = definition(name)
  const options: Record<string, {type: 'boolean' | 'string'; multiple: boolean}> = {}
  for (const [key, field] of Object.entries(fields)) {
    if (key !== positional) options[key] = { type: field === 'boolean' ? 'boolean' : 'string', multiple: field === 'array' }
  }
  const { values, positionals } = parseArgs({ args: argv.slice(n), options, allowPositionals: true })
  if (positionals.length !== Number(Boolean(positional))) throw new Error('Expected: ' + name + ' ' + (positional ?? ''))
  const args: Record<string, unknown> = { ...values }
  if (positional) args[positional] = positionals[0]
  for (const key of ['depth', 'limit']) if (key in args) args[key] = Number(args[key])
  return { name, args }
}

export interface Args {
  project?: string
  store?: string
  format?: string
  target?: string
  file?: string
  start?: string[]
  include?: string[]
  exclude?: string[]
  [key: string]: string | string[] | number | boolean | undefined
}

export interface Context {
  name: string
  args: Args
  project: string
  store: string
  dir?: string
  author?: Author
}

export function context(name: string, raw: Record<string, unknown>): Context {
  const def = definition(name)
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(def.fields, key)) throw new Error('Unknown argument: ' + key)
    const type = def.fields[key]
    const valid = type === 'integer' ? Number.isSafeInteger(value) && Number(value) > 0
      : type === 'array' ? Array.isArray(value) && value.every(v => typeof v === 'string')
      : type === 'string' ? typeof value === 'string' && value.trim() : typeof value === 'boolean'
    if (!valid) throw new Error('Invalid argument: ' + key)
  }
  for (const key of def.required) if (!Object.hasOwn(raw, key)) throw new Error('Missing argument: ' + key)
  const args = raw as Args
  if (!['json', 'md'].includes(args.format ?? 'json')) throw new Error('Invalid format')
  if (args.direction && !['in', 'out', 'both'].includes(String(args.direction))) throw new Error('Invalid direction')
  const project = resolve(args.project ?? '.')
  const store = resolve(project, args.store ?? (process.env.CODEBASE_ANALYSIS_STORE || 'codebase-analysis'))
  const dir = args.target ? targetDir(store, args.target) : undefined
  function identity(key: string) {
    const value = String(args['author-' + key] ?? process.env['CODEBASE_ANALYSIS_AUTHOR_' + key.toUpperCase()] ?? '').trim()
    if (!value) throw new Error('Missing author-' + key)
    return value
  }
  const author = def.write ? { harness: identity('harness'), model: identity('model'), session: identity('session') } : undefined
  return { name, args, project, store, dir, author }
}

export async function execute(name: string, raw: Record<string, unknown>) {
  const ctx = context(name, raw)
  const { args, store, project, dir } = ctx
  switch (name) {
    case 'verify':
      return (await import('./verify.ts')).verify(args.report as string | undefined)
    case 'init':
      init(store)
      return response('설치됨', [{ store }])
    case 'scope set': {
      if (args.file && (args.start || args.include || args.exclude)) throw new Error('Use file or inline scope')
      const scope = validateScope(args.file ? readJson(resolve(project, args.file)) : {
        schema_version: 1, target: args.target, start: args.start, include: args.include ?? ['**'], exclude: args.exclude ?? [],
      }, args.target!)
      init(store)
      mkdirSync(dir!, { recursive: true })
      writeFileSync(join(dir!, 'scope.json'), JSON.stringify(scope, null, 2) + '\n')
      return response('범위 설정됨', [scope])
    }
    case 'analyze':
      return response('준비됨', [await analyze(ctx)])
    case 'scope show':
      return page(args, '범위 설정됨', [readScope(dir!, args.target!)])
    case 'status': {
      const { state, next, ...details } = status(store, args.target)
      const result = response(state, [], { next, ...details })
      if (JSON.stringify(result).length + 13 <= 15000) return result
      return page(args, state, [{ next, ...details }])
    }
    case 'propose':
    case 'confirm':
    case 'reconfirm':
    case 'review complete':
    case 'review none':
      return writeProposal(ctx)
    case 'queue':
    case 'proposals':
    case 'overview':
    case 'find':
    case 'neighbors':
    case 'bundle':
    case 'unlinked':
      return query(ctx)
    default:
      throw new Error('No handler: ' + name)
  }
}
