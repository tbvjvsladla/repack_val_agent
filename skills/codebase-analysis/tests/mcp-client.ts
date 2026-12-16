import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

// Serial requests only. No SDK client dependency in the installed skill.
export async function withServer(run: (request: Request) => Promise<void>, options: string[] = []) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/mcp.ts', import.meta.url)), ...options],
    {stdio:['pipe','pipe','inherit']})
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  let id = 0
  function send(message: object) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n')
  }
  async function request(method: string, params: object = {}) {
    send({id:++id, method, params})
    const timeout = setTimeout(() => child.kill('SIGKILL'), 120000)
    try {
      while (true) {
        const line = await lines.next()
        assert.ok(!line.done, 'MCP server stopped during ' + method)
        const reply = JSON.parse(line.value)
        if (reply.method?.startsWith('notifications/')) continue
        assert.equal(reply.id, id)
        assert.ok(!reply.error, JSON.stringify(reply.error))
        return reply.result
      }
    } finally {
      clearTimeout(timeout)
    }
  }
  try {
    const init = await request('initialize', {protocolVersion:'2025-11-25', capabilities:{},
      clientInfo:{name:'codebase-analysis-test', version:'1'}})
    assert.equal(init.serverInfo.name, 'codebase-analysis')
    send({method:'notifications/initialized'})
    await run(request)
  } finally {
    child.stdin.end()
    child.kill()
  }
}

export type Request = (method: string, params?: object) => Promise<any>
