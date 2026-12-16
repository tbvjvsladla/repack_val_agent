import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { git, text } from './common.ts'

const checks = {
  'AGENTS.md': [/skills\/codebase-analysis\/SKILL.md/,/codebase-analysis\/README.md/,/\.gitignore/],
  '.gitignore': [/^\/\.mcp\.json$/m],
  'PUBLICATION.md': [/열한 스킬|11개? 스킬/,/codebase-analysis\//],
  'README.md': [/codebase-analysis\//,/기반 도구/],
  'assets/skill-layers.svg': [/codebase-analysis/,/기반/],
  'scripts/prepare_public.py': [/["']codebase-analysis["']/,/codebase-analysis\/README.md/,/codebase-analysis\/\.gitignore/,/\.npmrc/],
  'THIRD_PARTY_NOTICES.md': [/skills\/codebase-analysis\//,/codegraph/i,/MIT/,/auto-ontology/i,/context-mode/i],
}
const {values} = parseArgs({options:{files:{type:'string'}}})
assert.deepEqual(values.files!.split(','),Object.keys(checks))
for (const [file,patterns] of Object.entries(checks)) {
  assert(git('.','diff','--name-only','01a59d5','HEAD','--',file))
  git('.','diff','--quiet','HEAD','--',file)
  for (const pattern of patterns) assert.match(text(file),pattern)
}
console.log('RULES_APPLIED 7/7')
