import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'

const { values: { receipts, harness } } = parseArgs({
  options: { receipts: { type: 'string' }, harness: { type: 'string' } }
})
assert(receipts && (harness === 'claude' || harness === 'codex' || harness === 'agy'))
const model = { claude: 'sonnet', codex: 'gpt-6.1-terra', agy: 'gemini-4-hydrogen-medium' }[harness]
const read = (suffix: string) => readFileSync(join(receipts, harness + suffix), 'utf8')
const receipt = JSON.parse(read('.json'))
assert.equal(receipt.exit, 0)
assert.equal(receipt.model, model)
assert.equal(receipt.effort, 'medium')
assert.equal(receipt.stdout, harness + '.stdout')
assert.equal(receipt.stderr, harness + '.stderr')
assert.match(receipt.session, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i)
const stdout = read('.stdout')
const stderr = read('.stderr')
const argv: string[] = receipt.argv
assert(Array.isArray(argv) && argv.every(arg => typeof arg === 'string'))
assert.equal(basename(argv[0]), harness)

function option(name: string, value: string) {
  const index = argv.indexOf(name)
  assert(index > 0 && index === argv.lastIndexOf(name), name)
  assert.equal(argv[index + 1], value, name)
}

if (harness !== 'codex') {
  option('--model', model)
  option('--effort', 'medium')
  option('--output-format', harness === 'claude' ? 'json' : 'stream-json')
  assert(argv.includes('-p'))
}

if (harness === 'claude') {
  option('--tools', '')
  const result = JSON.parse(stdout)
  assert.equal(result.type, 'result')
  assert.equal(result.subtype, 'success')
  assert.equal(result.is_error, false)
  assert.deepEqual(result.errors ?? [], [])
  assert.deepEqual(result.permission_denials, [])
  assert.equal(result.session_id, receipt.session)
  // The JSON wrapper reports usage keys, not a separate primary-model event.
  assert.equal(receipt.observed, 'claude-sonnet-5-5')
  assert.deepEqual(Object.keys(result.modelUsage), [receipt.observed])
  assert.equal(result.result.trim(), 'OK')
} else {
  const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  if (harness === 'codex') {
    assert.equal(argv[1], 'exec')
    assert(argv.includes('--json'))
    option('-m', model)
    const settings = argv.filter(arg => arg.startsWith('model_reasoning_effort='))
    assert.deepEqual(settings, ['model_reasoning_effort="medium"'])
    assert.equal(argv[argv.indexOf(settings[0]) - 1], '-c')
    assert.equal(receipt.observed, null)
    assert.equal(events[0].type, 'thread.started')
    assert.equal(events[0].thread_id, receipt.session)
    assert.equal(events.at(-1).type, 'turn.completed')
    for (const event of events) {
      assert(['thread.started', 'turn.started', 'turn.completed', 'item.completed'].includes(event.type))
      if (event.type === 'thread.started') assert.equal(event.thread_id, receipt.session)
      assert(event.model == null)
      if (event.type === 'item.completed') assert.equal(event.item.type, 'agent_message')
    }
    const messages = events.filter(e => e.type === 'item.completed')
    assert.equal(messages.at(-1).item.text.trim(), 'OK')
  } else {
    assert.equal(events[0].event, 'init')
    assert.equal(events[0].conversation_id, receipt.session)
    assert.equal(events[0].init.model, model)
    assert.equal(receipt.observed, model)
    for (const event of events.slice(1, -1)) {
      assert.equal(event.event, 'step_update')
      assert.equal(event.step_update.conversation_id, receipt.session)
      assert.notEqual(event.step_update.state, 'ERROR')
      assert(!event.step_update.tool_info)
    }
    const last = events.at(-1)
    assert.equal(last.event, 'result')
    assert.equal(last.result.conversation_id, receipt.session)
    assert.equal(last.result.status, 'SUCCESS')
    assert.deepEqual(last.result.denied_actions ?? [], [])
    assert.doesNotMatch(stderr, /auto-denied/)
    assert.equal(last.result.response.trim(), 'OK')
  }
}
console.log('EXECUTOR_OK', harness)
