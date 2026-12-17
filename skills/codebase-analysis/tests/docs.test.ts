import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { commands } from '../src/commands.ts'

for (const path of ['SKILL.md', 'references/commands.md']) {
  test(path + ' documents every command, argument and access mode', () => {
    const text = readFileSync(new URL('../' + path, import.meta.url), 'utf8')
    const header = text.match(/^공통 옵션은 `([^`]+)`, 읽기 옵션은 `([^`]+)`, 쓰기 작성자 옵션은 `([^`]+)`/m)
    assert.ok(header)
    const flags = (s: string) => [...s.matchAll(/--([a-z-]+)/g)].map(m => m[1])
    const seen = []
    for (const [, usage, mode] of text.matchAll(/^\| `([^`]+)` \| (쓰기|읽기) \|/gm)) {
      const name = usage.split(/ (?=<|--|\[)/)[0]
      const def = commands[name]
      assert.ok(def, name)
      seen.push(name)
      assert.equal(mode, def.write ? '쓰기' : '읽기', name)
      const positional = usage.match(/<([a-z]+)>/)?.[1]
      assert.equal(positional, def.positional, name)
      const args = positional ? [positional] : []
      assert.deepEqual([...args, ...flags(usage.replace(/\[[^\]]+\]/g, ''))].sort(), [...def.required].sort(), name)
      assert.deepEqual([...args, ...flags(header[1]), ...flags(header[def.write ? 3 : 2]), ...flags(usage)].sort(),
        Object.keys(def.fields).sort(), name)
    }
    assert.deepEqual(seen.sort(), Object.keys(commands).sort())
  })
}
