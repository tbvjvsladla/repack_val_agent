import assert from 'node:assert/strict'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { git, text } from './common.ts'

const {values} = parseArgs({options:{package:{type:'string'}}})
const root = realpathSync(values.package!)
assert.equal(git(root,'rev-parse','--show-toplevel'),root)
assert(git(root,'rev-parse','HEAD'))
assert.equal(git(root,'status','--porcelain','--untracked-files=all'),'')
const files = git(root,'ls-files','-z').split('\0').filter(Boolean)
for (const required of ['README.md','LICENSE','SKILL.md','src/cli.ts','src/mcp.ts','references/commands.md',
  '.npmrc','package.json','package-lock.json','assets/store/README.md','assets/store/.gitignore'])
  assert(files.includes(required),required)
assert(files.some(f => /(^|\/)mini\/SKILL.md$/.test(f)))
for (const harness of ['claude','codex','agy'])
  assert(files.some(f => f.includes(harness) && /mcp/i.test(f)),harness)
for (const file of files) {
  assert(!/(^|\/)(node_modules|\.env|\.mcp\.json|envs|\.codex|\.claude)(\/|$)/.test(file),file)
  const path = join(root,file)
  assert(lstatSync(path).isFile(),file)
  const content = text(path)
  assert(!content.includes(process.cwd()) && !/\/home\/ash\/|codebase-analysis-lab-\d+|BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk-|ghp_|github_pat_)[\w-]{16,}|(?:_authToken|API_KEY|PASSWORD)\s*=\s*[^\s$<]{8,}/i.test(content),file)
}
console.log('PACKAGE_OK')
