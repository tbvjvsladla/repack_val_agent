import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commands } from '../src/commands.ts'
import { withServer } from './mcp-client.ts'

test('stdio exposes the command table, errors, skill and references', async () => {
  const store = join(mkdtempSync(join(tmpdir(),'mcp-test-')), 'absent')
  await withServer(async request => {
    const {tools} = await request('tools/list')
    assert.equal(tools.length, Object.keys(commands).length)
    for (const [name, def] of Object.entries(commands)) {
      const tool = tools.find((t:{name:string}) => t.name === name.replace(/[ -]/g,'_'))
      assert.equal(tool.annotations.readOnlyHint, !def.write)
      assert.deepEqual(tool.inputSchema.required ?? [], def.required)
      for (const [k,type] of Object.entries(def.fields)) assert.equal(tool.inputSchema.properties[k].type,type)
    }
    const status = await request('tools/call',{name:'status', arguments:{}})
    assert.equal(JSON.parse(status.content[0].text).state,'미설치')
    const error = await request('tools/call',{name:'status', arguments:{format:'bogus'}})
    assert.equal(error.isError,true)
    const {skills} = await request('skills/list')
    assert.equal(skills.length,1)
    const {uri} = skills[0]
    const {skill} = await request('skills/get',{uri})
    assert.equal(skill.frontmatter.name,'codebase-analysis')
    async function read(path:string) {
      const result = await request('resources/read',{uri:new URL(path,uri).href})
      return result.contents[0].text
    }
    assert.match(await read('SKILL.md'),/MCP 도구만 사용한다/)
    const path = 'references/commands.md'
    assert.equal(await read(path),readFileSync(new URL('../'+path,import.meta.url),'utf8'))
  }, ['--store',store])
})
