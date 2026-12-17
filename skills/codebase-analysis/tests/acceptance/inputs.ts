import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { frozen, git, text, workers } from './common.ts'

const {values} = parseArgs({options:{index:{type:'string'},workspaces:{type:'string'},'frozen-root':{type:'string'}}})
const rows = frozen(values.index!,values['frozen-root']!)
const skill = 'skills/codebase-analysis'
const commit = text('campaigns/ca-skill-261216/notes/skill-commit.txt').trim()
assert.match(commit,/^[0-9a-f]{40}$/)
const files = git('.','ls-tree','-r','--name-only',commit,'--',skill).split('\n')
assert(files.includes(skill+'/package-lock.json'))
for (const workspace of workers(values.workspaces!)) {
  for (const {scope} of rows.filter(r => r.answers))
    execFileSync('cmp',[join(dirname(values.index!),scope),join(workspace,scope)])
  execFileSync('cmp',[skill+'/package-lock.json',join(workspace,skill,'package-lock.json')])
  assert.deepEqual(git(workspace,'ls-files','--',skill).split('\n'),files)
  for (const file of files)
    execFileSync('cmp',['-',join(workspace,file)],{input:execFileSync('git',['show',commit+':'+file])})
}
console.log('INPUTS_SAME')
