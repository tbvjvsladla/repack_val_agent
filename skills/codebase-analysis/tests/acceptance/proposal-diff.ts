import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readCanon } from '../../src/analyze.ts'
import { pages, targets, workers } from './common.ts'

const {values} = parseArgs({options:{targets:{type:'string'},workspaces:{type:'string'},out:{type:'string'}}})
assert.deepEqual(values.targets!.split(','),targets)
const stores = workers(values.workspaces!).map(w => join(w,'codebase-analysis'))
const lines = ['# 섹션별 제안 비교','']
const row = (...cells: string[]) => lines.push('| '+cells.map(c => c.replaceAll('|','&#124;').replaceAll('\n',' ')).join(' | ')+' |')
for (const target of targets) {
  const columns = await Promise.all(stores.map(async store => Map.groupBy(await pages(store,target,'proposals'),p => p.from)))
  const ids = new Set(readCanon(join(stores[0],target)).nodes.filter(n => n.kind === 'sec').map(n => n.id))
  for (const column of columns) for (const id of column.keys()) ids.add(id)
  lines.push('## '+target,'')
  row('섹션','Claude','Codex','agy')
  row('---','---','---','---')
  row('총 제안 수',...columns.map(c => String([...c.values()].flat().length)))
  for (const id of ids)
    row(id,...columns.map(c => (c.get(id) ?? []).map(p => p.type+' → '+p.to+' ('+p.status+')').sort().join('<br>') || '—'))
  lines.push('')
}
writeFileSync(values.out!,lines.join('\n'))
console.log('DIFF_TABLE_OK')
