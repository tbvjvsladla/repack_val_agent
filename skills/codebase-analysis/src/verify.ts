import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { response } from './response.ts'

const src = import.meta.dirname
const root = dirname(src)

export function artifacts(installed:string, baseline:string) {
  const unexpected:string[] = []
  const bundled:string[] = []
  for (const file of readdirSync(installed,{recursive:true})) {
    if (/(^|\/)build\/Release$/.test(file)) unexpected.push(file)
    else if (file.endsWith('.node')) {
      const original = join(baseline,file)
      if (existsSync(original) && readFileSync(original).equals(readFileSync(join(installed,file)))) bundled.push(file)
      else unexpected.push(file)
    }
  }
  return {unexpected,bundled}
}

export function scriptLines(log:string) {
  return log.split(/\r?\n/).filter(line => /^(npm (info|verbose) run |npm (info|verbose) lifecycle |>|gyp info )/.test(line))
}

function install(cwd:string) {
  for (const file of ['package.json','package-lock.json','.npmrc']) copyFileSync(join(root,file),join(cwd,file))
  const configured = /^\s*ignore-scripts\s*=\s*true\s*$/m.test(readFileSync(join(cwd,'.npmrc'),'utf8'))
  const effective = execFileSync('npm',['config','get','ignore-scripts'],{cwd,encoding:'utf8'}).trim()
  if (!configured || effective !== 'true') return {ok:false,configured,effective,error:'Installation scripts must be disabled'}
  const ci = spawnSync('npm',['ci','--ignore-scripts','--no-audit','--no-fund','--prefer-offline','--loglevel=verbose'],
    {cwd,encoding:'utf8',timeout:180000,maxBuffer:8*1024*1024})
  const log = ci.stdout + '\n' + ci.stderr
  const scripts = scriptLines(log)
  const result = {configured,effective,exit:ci.status,scripts}
  if (ci.error || ci.status !== 0 || !/^npm (verbose exit 0|info ok)/m.test(log))
    return {...result,ok:false,error:ci.error?.message ?? 'Missing successful npm ci log',tail:log.slice(-800)}
  const files = artifacts(join(cwd,'node_modules'),join(root,'node_modules'))
  return {...result,...files,ok:!scripts.length && !files.unexpected.length}
}

export function inspect(directory:string) {
  const issues:string[] = []
  const files = readdirSync(directory,{recursive:true}).filter(f=>/\.[cm]?[jt]s$/.test(f))
  const read = (file:string) => readFileSync(join(directory,file),'utf8')
  for (const file of ['cli.ts','mcp.ts']) {
    if (!/^\s*import\s+['"]\.\/guard\.ts['"]/.test(read(file))) issues.push(file+' guard order')
  }
  let loads = 0
  for (const file of files) {
    const source = read(file)
    const executable = file === 'guard.ts' ? source.replace(/process\.dlopen = function blocked/,'') : source
    if (/process\s*\.\s*dlopen\b|\bdlopen\s*\(|\[['"]dlopen['"]\]|(?:import|require|from)\s*\(?\s*['"`][^'"`\n]*(?:\.node|node-gyp-build|node-pre-gyp|bindings)['"`]/.test(executable))
      issues.push(file+' native loader')
    const calls = source.match(/\bLanguage\s*\.\s*load\s*\(/g) ?? []
    loads += calls.length
    if (calls.length && (file !== 'code.ts' || !/const wasm = new URL\([^\n]*['"]\.wasm['"], import.meta.url\)/.test(source)
      || !/Language\.load\(fileURLToPath\(wasm\)\)/.test(source))) issues.push(file+' grammar path')
  }
  if (loads !== 1) issues.push('Expected one WASM loader')
  return {ok:issues.length===0,files,loads,issues}
}

// A caller running in a Git hook may have redirected the index and worktree.
function fixtureEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_')))
}

export function probe(cwd:string, args:string[], input='', control=false) {
  const child = spawnSync(process.execPath,['--import',join(src,'native-hook.ts'),...args],{
    cwd,encoding:'utf8',timeout:60000,stdio:['pipe','pipe','pipe','pipe'],input,
    env:{...fixtureEnv(),CODEBASE_ANALYSIS_STORE:join(cwd,'store'),CODEBASE_ANALYSIS_AUTHOR_HARNESS:'node',
      CODEBASE_ANALYSIS_AUTHOR_MODEL:'fixture',CODEBASE_ANALYSIS_AUTHOR_SESSION:'verify'},
  })
  const [ready,...attempts] = (child.output[3] ?? '').trim().split('\n')
  const observed = {exit:child.status,hook:ready==='ready',attempts}
  if (child.error || child.status !== 0 || !observed.hook || attempts.length !== Number(control))
    throw new Error(JSON.stringify({...observed,error:child.error?.message ?? child.stderr?.slice(-500)}))
  return {observed,stdout:child.stdout}
}

function runtime(cwd:string) {
  const steps:Record<string,unknown> = {}
  try {
    const fake = join(cwd,'fake.node')
    writeFileSync(fake,'')
    const check = probe(cwd,['--import',join(src,'guard.ts'),'--input-type=commonjs','-e',
      "try { require(process.argv[1]) } catch(e) { if(e.message !== 'Native addons are disabled') throw e; console.log('blocked') }",fake],'',true)
    if (check.stdout.trim() !== 'blocked' || JSON.parse(check.observed.attempts[0]).filename !== fake)
      throw new Error('Control did not detect blocked addon')
    steps.control = check.observed

    writeFileSync(join(cwd,'SKILL.md'),'# Guide\nRun the task.\n')
    writeFileSync(join(cwd,'task.py'),'def run(): pass\n')
    execFileSync('git',['init','-q'],{cwd,env:fixtureEnv()})
    execFileSync('git',['add','-f','SKILL.md','task.py'],{cwd,env:fixtureEnv()})
    const target = 'mini'
    const commands = [
      ['init'],['scope','set','--start','SKILL.md'],['analyze','--root',cwd],['overview'],
      ['propose','--from','SKILL.md:2','--to','task.py#run','--type','invokes','--evidence','SKILL.md:2-2'],
    ]
    for (const argv of commands) {
      const child = probe(cwd,[join(src,'cli.ts'),...argv,...(argv[0]==='init'?[]:['--target',target])])
      const {state,returned} = JSON.parse(child.stdout)
      if (!state || !returned) throw new Error(argv[0]+' failed')
      steps[argv[0]] = {...child.observed,state}
    }

    const messages = [
      {id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'verify',version:'1'}}},
      {method:'notifications/initialized'},
      {id:2,method:'tools/call',params:{name:'proposals',arguments:{target,store:join(cwd,'store')}}},
    ]
    const input = messages.map(m=>JSON.stringify({jsonrpc:'2.0',...m})+'\n').join('')
    const mcp = probe(cwd,[join(src,'mcp.ts')],input)
    const replies = mcp.stdout.trim().split('\n').map(line=>JSON.parse(line))
    const reply = replies.find(r=>r.id===2)?.result
    if (replies.find(r=>r.id===1)?.result?.serverInfo.name !== 'codebase-analysis' ||
        !reply || reply.isError || JSON.parse(reply.content[0].text).total !== 1)
      throw new Error('MCP failed to return the proposal: '+mcp.stdout.slice(-500))
    steps.mcp = mcp.observed
    return {ok:true,steps}
  } catch(error) {
    return {ok:false,steps,error:String(error)}
  }
}

export function verify(report?:string) {
  const checks:Record<string,{ok:boolean,error?:string}> = {}
  for (const [name,run] of Object.entries({install,runtime,static:()=>inspect(src)})) {
    try {
      const cwd = mkdtempSync(join(tmpdir(),'ca-'+name+'-'))
      try { checks[name] = run(cwd) }
      finally { rmSync(cwd,{recursive:true,force:true}) }
    } catch(error) { checks[name] = {ok:false,error:String(error)} }
  }
  const failed = Object.keys(checks).filter(name=>!checks[name].ok)
  const status = failed.length ? 'FAIL' : 'PASS'
  if (report) {
    mkdirSync(dirname(report),{recursive:true})
    writeFileSync(report,JSON.stringify({status,checks},null,2)+'\n')
  }
  if (failed.length) throw new Error('FAIL '+failed.map(name=>name+' '+JSON.stringify(checks[name])).join('\n'))
  return response('NATIVE_VERIFY_OK',[checks])
}
