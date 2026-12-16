import './guard.ts'
import { readFileSync, readdirSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { fromJsonSchema, McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { memorySkillFiles, SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import { commands, execute, render } from './commands.ts'

const { values } = parseArgs({ options: { project: {type:'string'}, store: {type:'string'} } })
const server = new McpServer({ name: 'codebase-analysis', version: '1.0.0' })

for (const [name, { fields, required, write }] of Object.entries(commands)) {
  const properties = Object.fromEntries(Object.entries(fields).map(([key, type]) =>
    [key, type === 'array' ? {type, items:{type:'string'}} : type === 'integer' ? {type, minimum:1} : {type}]))
  server.registerTool(name.replace(/[ -]/g, '_'), {
    description: 'codebase-analysis ' + name,
    annotations: { readOnlyHint: !write, openWorldHint: false },
    inputSchema: fromJsonSchema({ type:'object', properties, required, additionalProperties:false }),
  }, async args => {
    try {
      const input = {...values, ...args}
      const text = render(await execute(name, input), input.format)
      return { content:[{type:'text', text}] }
    } catch (error) {
      return { isError:true, content:[{type:'text', text:String(error).slice(0,2000)}] }
    }
  })
}

const root = new URL('../', import.meta.url)
const guide = readFileSync(new URL('SKILL.md', root), 'utf8')
const notice = '이 서버에서는 CLI를 실행하지 말고 MCP 도구만 사용한다. 명령의 공백과 하이픈은 밑줄로 바꾼다. 옵션은 -- 없이 하이픈을 유지하고 위치 인자는 query, point, id를 쓴다. 참조는 같은 스킬의 MCP 리소스로 읽는다.'
const files: Record<string,string> = {
  'codebase-analysis/SKILL.md': guide.replace(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)/, '$1\n' + notice + '\n\n'),
}
const refs = new URL('references/', root)
for (const entry of readdirSync(refs, {withFileTypes:true})) {
  if (entry.isFile() && entry.name.endsWith('.md'))
    files['codebase-analysis/references/' + entry.name] = readFileSync(new URL(encodeURIComponent(entry.name), refs), 'utf8')
}
const skills = await SkillsExtension.load(memorySkillFiles(files), {strict:true})
skills.attach(server)
await server.connect(new StdioServerTransport())
