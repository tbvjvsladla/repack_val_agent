import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { artifacts, inspect, probe, scriptLines } from '../src/verify.ts'

function scratch(t:test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'native-test-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('separate bundled addons and JS build directories from new binaries', t=>{
  const dir = scratch(t)
  const base = join(dir,'base')
  const next = join(dir,'next')
  mkdirSync(base)
  mkdirSync(join(next,'build'),{recursive:true})
  for (const path of [base,next]) writeFileSync(join(path,'included.node'),'bundled')
  assert.deepEqual(artifacts(next,base),{unexpected:[],bundled:['included.node']})
  mkdirSync(join(next,'build','Release'))
  writeFileSync(join(next,'created.node'),'new')
  writeFileSync(join(next,'included.node'),'changed')
  assert.deepEqual(artifacts(next,base).unexpected.sort(),['build/Release','created.node','included.node'])
  assert.equal(scriptLines('npm info run pkg@1 install\nnpm info ok').length,1)
})

test('reject late guard, non-WASM grammars and explicit addon loading', t=>{
  const dir = scratch(t)
  cpSync(join(import.meta.dirname,'../src'),dir,{recursive:true})
  assert.deepEqual(inspect(dir).issues,[])
  writeFileSync(join(dir,'cli.ts'),"import './other.ts'\nimport './guard.ts'")
  const code = join(dir,'code.ts')
  writeFileSync(code,readFileSync(code,'utf8').replace('.wasm','.js'))
  writeFileSync(join(dir,'other.ts'),"require('./bad.node')")
  assert.deepEqual(inspect(dir).issues.sort(),['cli.ts guard order','code.ts grammar path','other.ts native loader'])
})

test('monitor catches even a swallowed addon error and rejects missing observation', t=>{
  const dir = scratch(t)
  writeFileSync(join(dir,'fake.node'),'')
  const argv = ['--import',join(import.meta.dirname,'../src/guard.ts'),'--input-type=commonjs','-e',
    "try { require('./fake.node') } catch(e) { console.log(e.message) }"]
  assert.throws(()=>probe(dir,argv),/fake\.node/)
  assert.throws(()=>probe(dir,['-e','void 0'],'',true),/attempts/)
  const control = probe(dir,argv,'',true)
  assert.equal(control.stdout.trim(),'Native addons are disabled')
  assert.equal(JSON.parse(control.observed.attempts[0]).filename,join(dir,'fake.node'))
})
