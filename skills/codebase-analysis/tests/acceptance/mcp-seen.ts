import assert from 'node:assert/strict'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readJson } from '../../src/store.ts'
import { commands } from '../../src/commands.ts'
import { text } from './common.ts'

const {values:{receipts}} = parseArgs({options:{receipts:{type:'string'}}})
assert(receipts)
for (const harness of ['codex','agy']) {
  const receipt = readJson(join(receipts,harness+'.json'))
  const {session,model,effort,observed,exit} = receipt
  assert.match(session,/^[a-f0-9-]{36}$/i)
  assert.equal(exit,0)
  assert.equal(effort,'medium')
  assert.equal(model,harness === 'codex' ? 'gpt-6.1-terra' : 'gemini-4-hydrogen-medium')
  assert.equal(observed,harness === 'codex' ? null : model)
  const read = suffix => text(join(receipts,harness+suffix)).trim().split('\n').map(line => JSON.parse(line))
  const events = read('.stdout')
  text(join(receipts,harness+'.stderr'))
  if (harness === 'codex') {
    assert.equal(events[0].thread_id,session)
    assert.equal(events.at(-1).type,'turn.completed')
  } else {
    assert.equal(events[0].conversation_id,session)
    assert.equal(events[0].init.model,model)
    assert.equal(events.at(-1).result.status,'SUCCESS')
  }
  // The CLI may suppress discovery events. Use the raw stdio stream for this session.
  const pending = new Map()
  const names = Object.keys(commands).map(n => n.replaceAll(' ','_'))
  let listed = false, called = false
  for (const msg of read('.'+session+'.jsonl')) {
    assert.equal(msg.jsonrpc,'2.0')
    if (msg.method && msg.id != null) pending.set(msg.id,msg)
    const req = pending.get(msg.id)
    if (!req || !msg.result) continue
    pending.delete(msg.id)
    if (req.method === 'tools/list') {
      const tools = msg.result.tools.map(t => t.name)
      listed = names.every(n => tools.includes(n))
    } else if (listed && req.method === 'tools/call' && !msg.result.isError) {
      const command = commands[req.params.name.replaceAll('_',' ')]
      if (!command || command.write) continue
      const reply = JSON.parse(msg.result.content[0].text)
      if (reply.state && Array.isArray(reply.items) && reply.returned === reply.items.length) called = true
    }
  }
  assert(listed && called,harness)
}
console.log('MCP_SEEN 2/2')
