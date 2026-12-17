import '../../src/guard.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { execute } from '../../src/commands.ts'
import { readJson } from '../../src/store.ts'

export const targets = ['progress-monitor','wiki-desk-init-261213','skills-rules']
export const harnesses = ['claude','codex','agy']
export const text = (file: string) => readFileSync(file,'utf8')
export const git = (dir: string,...args: string[]) =>
  execFileSync('git',['-C',dir,...args],{encoding:'utf8'}).trimEnd()

export function distinct(value: string, count: number) {
  const paths = value.split(',').map(p => realpathSync(p))
  assert.equal(paths.length,count)
  assert.equal(new Set(paths).size,count)
  return paths
}

export function workers(value: string) {
  const paths = distinct(value,3)
  assert.deepEqual(paths.map(p => basename(p)),harnesses.map(h => 'w-'+h))
  return paths
}

export function frozen(index: string, root: string) {
  const { targets: rows } = readJson(index)
  assert.equal(rows.length,7)
  assert.equal(new Set(rows.map(r => r.target)).size,7)
  assert.deepEqual(rows.filter(r => r.answers).map(r => r.target).sort(),targets.toSorted())
  for (const {target,commit,scope} of rows) {
    assert.match(target,/^[a-z0-9-]+$/)
    assert.equal(scope,'scope/'+target+'.json')
    const dir = join(root,target)
    assert.match(commit,/^[a-f0-9]{7,40}$/)
    assert(git(dir,'rev-parse','HEAD').startsWith(commit))
    assert.equal(git(dir,'status','--porcelain'),'')
  }
  return rows
}

export function compare(a: string,b: string) {
  for (const path of ['canon','view'])
    execFileSync('diff',['-r',join(a,path),join(b,path)])
}

// next can point inside one long JSON item. Count that item only once.
export async function pages(store: string,target: string,name: string,args = {},run = execute,repeat = false) {
  const items: any[] = []
  let cursor: string | null = null, fragment = '', total: number | undefined
  do {
    const request = { store,target,...args,...(cursor ? {cursor} : {}) }
    const page = await run(name,request)
    if (repeat) assert.deepEqual(page,await run(name,request))
    assert.equal(page.state,name === 'scope show' ? '범위 설정됨' : '준비됨')
    assert(JSON.stringify(page).length <= 15000)
    assert.equal(page.limits.chars,15000)
    assert.equal(page.returned,page.items.length)
    assert(page.returned <= (name === 'find' ? 10 : 20))
    if (name !== 'status') assert.equal((page.limits as {items?:number}).items,name === 'find' ? 10 : 20)
    assert.equal(page.total,page.returned + page.remaining)
    total ??= page.total
    assert.equal(page.total,total - items.length)
    if (name === 'status') { assert(!page.truncated && page.next); return [] }
    assert.equal(page.truncated,page.next !== null)
    for (const row of page.items as any[]) {
      if ('json_fragment' in row) {
        assert.equal(row.offset,fragment.length)
        assert(row.json_fragment.length)
        fragment += row.json_fragment
        if (!row.complete) continue
        items.push(JSON.parse(fragment))
        fragment = ''
      } else {
        assert(!fragment)
        items.push(row)
      }
    }
    cursor = page.next
    assert.equal(page.truncated,items.length < total)
    if (page.truncated) {
      assert(page.returned)
      assert.equal(cursor,String(items.length)+(fragment ? '.'+fragment.length : ''))
    }
  } while (cursor)
  assert(!fragment)
  assert.equal(items.length,total)
  return items
}
