import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseCli, execute, context } from '../src/commands.ts'
import { fileId, fingerprint, idAllocator } from '../src/model.ts'
import { inputs, validateScope } from '../src/store.ts'

const author = { 'author-harness': 'test', 'author-model': 'test', 'author-session': 'test' }
const scope = { schema_version: 1 as const, target: 'example', start: ['SKILL.md'], include: ['**'], exclude: ['hidden/**'] }

test('shared command arguments and identity', () => {
  assert.deepEqual(parseCli(['neighbors', 'file:a', '--target', 'x', '--limit', '3', '--with-text']).args,
    { point: 'file:a', target: 'x', limit: 3, 'with-text': true })
  assert.deepEqual(parseCli(['scope', 'set', '--start', 'a', '--start', 'b']).args.start, ['a', 'b'])
  assert.throws(() => context('init', { ...author, 'author-model': '  ' }))
  assert.throws(() => context('status', { target: '../bad' }))
  assert.throws(() => context('status', { root: '.' }))
  assert.throws(() => validateScope({ ...scope, start: ['/tmp/a'] }, scope.target))
  assert.throws(() => validateScope({ ...scope, include: ['x/../**'] }, scope.target))
  assert.equal(context('init', author).author?.session, 'test')
})

test('IDs use source order, heading paths and qualified names', () => {
  const alloc = idAllocator()
  assert.equal(fileId('a'), 'file:a')
  assert.deepEqual(alloc('sec', 'a', ['x', 'y']), { id: 'sec:a#x / y' })
  assert.deepEqual(alloc('sec', 'a', ['x', 'y']), { id: 'sec:a#x / y~2', duplicate_heading: true })
  assert.equal(alloc('sym', 'a', ['C', 'f']).id, 'sym:a#C.f')
  assert.equal(alloc('sym', 'a', ['C', 'f']).id, 'sym:a#C.f~2')
})

test('read-only status, init preservation, tracked scope and stale detection', async () => {
  const project = mkdtempSync(join(tmpdir(), 'ca-base-'))
  const store = join(project, 'data')
  const target = scope.target
  const dir = join(store, target)
  const opts = { project, store, target }
  const state = async () => (await execute('status', opts)).state
  assert.equal(await state(), '미설치')
  assert.equal(existsSync(store), false)
  await execute('init', { project, store, ...author })
  writeFileSync(join(store, 'README.md'), 'keep')
  assert.equal(await state(), '범위 설정 없음')
  symlinkSync(project, join(store, 'alias'))
  await assert.rejects(execute('scope set', { ...opts, ...author, target: 'alias', start: scope.start }))
  await execute('scope set', { ...opts, ...author, start: scope.start, exclude: scope.exclude })
  assert.equal(readFileSync(join(store, 'README.md'), 'utf8'), 'keep')
  assert.deepEqual((await execute('scope show', opts)).items, [scope])
  assert.equal(await state(), '정본 없음')
  execFileSync('git', ['init', '-q', project], { stdio: ['ignore', 'pipe', 'pipe'] })
  mkdirSync(join(project, 'hidden'))
  for (const path of ['SKILL.md', 'hidden/x', '.dot']) writeFileSync(join(project, path), 'x')
  execFileSync('git', ['-C', project, 'add', '-f', 'SKILL.md', 'hidden/x', '.dot', 'data/README.md'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const { files } = inputs(project, store, scope)
  assert.deepEqual(files, ['.dot', 'SKILL.md'])
  mkdirSync(join(dir, 'canon'))
  for (const file of ['edges', 'nodes', 'unresolved']) writeFileSync(join(dir, 'canon', file + '.jsonl'), '')
  writeFileSync(join(dir, 'canon/manifest.json'), JSON.stringify({
    schema_version: 1, scope, files: files.map(path => ({ path, fingerprint: fingerprint('x') })), counts: {},
  }))
  assert.equal(await state(), '원본 없음')
  mkdirSync(join(dir, 'runs'))
  writeFileSync(join(dir, 'runs/1.json'), JSON.stringify({ root: project }))
  assert.equal(await state(), '준비됨')
  writeFileSync(join(project, 'SKILL.md'), 'changed')
  assert.equal(await state(), '낡음')
})
