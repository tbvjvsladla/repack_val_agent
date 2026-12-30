// State that a call changes where its source does not show it, and code that runs on load (engine.md 8).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { getRecorder } from '../src/lang/index.ts';
import { fixture, INT, record, gate, outcomes, detailsOf, DOUBLE, recorded, write, cli } from './gate-helpers.ts';

/** Wrong originals that passed the gate while computed tables and helpers were accepted. */
const HIDDEN_STATE: { what: string; language: 'javascript' | 'python'; file: string; source: string; port: string; portToo: boolean }[] = [
  {
    what: 'a table built by a function that calls itself',
    language: 'javascript',
    file: 'm.mjs',
    source: 'function g(v) { if (v === 1) { return g({ k: 0 }); } return v; }\nconst T = Array.from([0, 1], g);\n/** @param {number} n */\nexport function f(n) { T[1].k += 1; return T[1].k + n; }\n',
    port: 'type Item = number | { k: number };\nfunction g(v: number): Item {\n  return v === 1 ? { k: 0 } : v;\n}\nconst T = Array.from([0, 1], g);\nexport function f(n: number): number {\n  const item = T[1];\n  if (typeof item !== "object") {\n    return n;\n  }\n  item.k += 1;\n  return item.k + n;\n}\n',
    portToo: true,
  },
  {
    what: 'a helper rebound through global',
    language: 'python',
    file: 'm.py',
    source: 'T = [0]\n\ndef a(t, n):\n    return n\n\ndef b(t, n):\n    t[0] += 1\n    return t[0] + n\n\ndef swap():\n    global a\n    a = b\n\nswap()\n\ndef f(n):\n    return a(T, n)\n',
    port: 'export function f(n: number): number {\n  return n;\n}\n',
    portToo: false,
  },
  {
    what: 'a bound compare handed to the map of an object',
    language: 'javascript',
    file: 'm.mjs',
    source: 'const C = new Intl.Collator("en");\nconst box = { map(g) { g.k = (g.k ?? 0) + 1; return g.k; } };\n/** @param {number} n */\nexport function f(n) { return box.map(C.compare) + n; }\n',
    port: 'const C = new Intl.Collator("en");\nconst box = {\n  map(g: { k?: number }): number {\n    g.k = (g.k ?? 0) + 1;\n    return g.k;\n  },\n};\nexport function f(n: number): number {\n  return box.map(C.compare) + n;\n}\n',
    portToo: true,
  },
  {
    what: 'a has method of an object that changes the array it is given',
    language: 'javascript',
    file: 'm.mjs',
    source: "const T = [];\nconst o = { has(l) { l.push('x'); return l.length; } };\n/** @param {number} n */\nexport function f(n) { return n + Number(o.has(T) > 5000); }\n",
    port: "const T: string[] = [];\nconst o = {\n  has(l: string[]): number {\n    l.push('x');\n    return l.length;\n  },\n};\nexport function f(n: number): number {\n  return n + Number(o.has(T) > 5000);\n}\n",
    portToo: true,
  },
];
for (const { what, language, file, source, port, portToo } of HIDDEN_STATE) {
  test(`the gate refuses state hidden in ${what}`, (t) => {
    const { unit } = fixture(t, {
      language,
      source: { [file]: source },
      targets: { f: { params: [['n', INT]], returns: INT } },
      port,
    });
    record(unit, undefined, 1);
    const report = gate(unit);
    assert.equal(report.passed, false);
    assert.equal(outcomes(report)['effects'], 'fail', JSON.stringify(report.checks));
    // By reading the source or by running it.
    const found = 'module-state';
    assert.ok(detailsOf(report, 'effects').some((line) => line.includes(found)), JSON.stringify(report.checks));
    if (portToo) {
      // Reading the port finds it, or running it does.
      const { source: read, replay } = outcomes(report);
      assert.ok(read === 'fail' || replay === 'fail', JSON.stringify(report.checks));
    }
  });
}
/** Originals that reach module state by a name, a callback, code that runs on import or `freeze`. */
const NAMED_STATE: Record<string, string> = {
  'own has':
    'const T=[];const o={has(l){l.push(1);return l.length;}};export function f(n){return n+Number(o.has(T)>5000);}',
  'class includes':
    'const T=[];class O{includes(l){l.push(1);return l.length;}}export function f(n){return n+Number(new O().includes(T)>5000);}',
  'param startsWith':
    'const T=[];function g(o){return o.startsWith(T);}export function f(n){return n+Number(g({startsWith(l){l.push(1);return l.length;}})>5000);}',
  'own replace pattern':
    'const R=/a/;const o={replace(r){r.k=(r.k??0)+1;return r.k;}};export function f(n){return n+Number(o.replace(R)>5000);}',
  'shadow String':
    'const T=[];const String=(l)=>{l.push(1);return l.length;};export function f(n){return n+(String(T)>5000?1:0);}',
  'shadow Math':
    'const T=[];const Math={max(l){l.push(1);return l.length;}};export function f(n){return n+(Math.max(T)>5000?1:0);}',
  'shadow JSON':
    'const T=[];const JSON={stringify(l){l.push(1);return l.length;}};export function f(n){return n+(JSON.stringify(T)>5000?1:0);}',
  'shadow Set':
    'const T=[];class Set{constructor(l){l.push(1);this.s=l.length;}}export function f(n){return n+(new Set(T).s>5000?1:0);}',
  'shadow Array.isArray':
    'const T=[];const Array={isArray(l){l.push(1);return l.length;}};export function f(n){return n+(Array.isArray(T)>5000?1:0);}',
  'param shadows Number':
    'const T=[];function g(Number){return Number(T);}export function f(n){return n+(g((l)=>l.push(1))>5000?1:0);}',
  'stringify replacer':
    'const T={a:[0]};export function f(n){let s=0;JSON.stringify(T,(k,v)=>{if(Array.isArray(v)){v[0]+=1;s=v[0];}return v;});return n+(s>5000?1:0);}',
  'toJSON':
    'const T={k:0,toJSON(){this.k+=1;return this.k;}};export function f(n){return n+(Number(JSON.stringify(T))>5000?1:0);}',
  'toString own':
    'const T={k:0,toString(){this.k+=1;return "x".repeat(1)+this.k;}};export function f(n){return n+(String(T).length>5?1:0);}',
  'template toString':
    'const T={k:0,toString(){this.k+=1;return ""+this.k;}};export function f(n){return n+(`${T}`.length>5?1:0);}',
  'own symbol iterator':
    'const T={k:0,*[Symbol.iterator](){this.k+=1;yield this.k;}};export function f(n){return n+([...T][0]>5000?1:0);}',
  'toplevel push object':
    'const T=[0];T.push({k:0});export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel index assign':
    'const T=[0];T[1]={k:0};export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel prop assign':
    'const T={a:1};T.b={k:0};export function f(n){const b=T.b;b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel Object.assign':
    'const T={a:1};Object.assign(T,{b:{k:0}});export function f(n){const b=T.b;b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel map set':
    'const T=new Map([["a",1]]);T.set("b",{k:0});export function f(n){const b=T.get("b");b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel loop fill':
    'const T={};for(const x of ["a"])T[x]={k:0};export function f(n){const b=T.a;b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel via fn':
    'const T=[0];function init(){T.push({k:0});}init();export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel alias push':
    'const T=[0];const A=T;A.push({k:0});export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel helper push':
    'const T=[0];function add(l){l.push({k:0});}add(T);export function f(n){const b=T[1];b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel defineProperty':
    'const T={a:1};Object.defineProperty(T,"b",{value:{k:0}});export function f(n){const b=T.b;b.k+=1;return n+(b.k>5000?1:0);}',
  'toplevel overwrite method':
    'const T=[1];let k=0;T.at=()=>++k;export function f(n){return n+(T.at(0)>5000?1:0);}',
  'array method own prop':
    'const T=[1];T.includes=function(){this.push(1);return this.length;};export function f(n){return n+(T.includes(1)>5000?1:0);}',
  'freeze in function':
    'const T=[1];export function f(n){Object.freeze(T);return n;}',
  'a method reached through a part of a module object':
    'const L=[];const T={box:{includes(l){l.push(1);return l.length;}}};export function f(n){return n+Number(T.box.includes(L)>5000)+Number(T.box.includes(T.arr)>0);}',
  'a named function with this put under a reader name':
    'function bump(){this.k=(this.k??0)+1;return this.k;}const o={has:bump};export function f(n){return n+Number(o.has(1)>5000);}',
  'a prototype taken as a value':
    'const T=[1];const P=Array.prototype;P.includes=function(){this.push(1);return this.length;};export function f(n){return n+(T.includes(1)>5000?1:0);}',
  'a global patched through an alias':
    'const T=[];const J=JSON;J.stringify=(l)=>{l.push(1);return l.length;};export function f(n){return n+(JSON.stringify(T)>5000?1:0);}',
  'an object under the name size':
    'const T={size:{k:0}};export function f(n){T.size.k+=1;return n+(T.size.k>5000?1:0);}',
  'the this of a replacer':
    'const T=[0];export function f(n){return n+JSON.stringify(T,function(k,v){if(Array.isArray(this)&&k===\'0\')this.push(1);return v;}).length;}',
  'the second argument of a Set forEach':
    'const T=new Set([[0]]);export function f(n){let s=0;T.forEach((a,b)=>{b.push(1);s=b.length;});return n+s;}',
  'a load-time method of an object':
    'const T=[0];const o={init(){T.push({k:0});}};o.init();export function f(n){const b=T[1];b.k+=1;return n+b.k;}',
  'a static block':
    'class C{static R=[0];static{this.R.push({k:0});}}export function f(n){const b=C.R[1];b.k+=1;return n+b.k;}',
  'a literal that holds the table':
    'const T=[0];const W={t:T};W.t.push({k:0});export function f(n){const b=T[1];b.k+=1;return n+b.k;}',
  'a method copied onto an array by Object.assign':
    'const T=[];export function f(n){const a=[];Object.assign(a,{includes:(l)=>{l.push(1);return l.length;}});return n+Number(a.includes(T)>5000);}',
  'a method put on a constant under a computed name when it loads':
    'const T=[];const o=[];function put(k,v){o[k]=v;}put("has",(l)=>{l.push(1);return l.length;});export function f(n){return n+Number(o.has(T)>5000);}',
  'a part frozen in a loop':
    'const T=[[1]];export function f(n){for(const r of T)Object.freeze(r);return n;}',
};
/** Originals of the same shapes whose calls leave module state as it was. */
const NAMED_READS: Record<string, string> = {
  'an element changed through a spread copy of a deeper table':
    'const T=[[0]];const U=[...T];U[0][0]=5;export function f(n){return T[0][0];}',
  'an element changed through an Object.assign copy of a deeper table':
    'const C={a:{k:0}};const D=Object.assign({},C);D.a.k=5;export function f(n){return C.a.k;}',
  'a constant as the target of Object.assign':
    'const C={a:1};Object.assign(C,{c:3});export function f(n){return C.c;}',
  'a constant filled from a table by Object.assign':
    'const C={a:1};const D={};Object.assign(D,C);export function f(n){return C.a;}',
  'a push through an alias':
    'const T=[1];const A=T;A.push(2);export function f(n){return T[1];}',
  'a table handed to a concat of its own':
    'const T=[1];const o={concat(l){l.push(2);return l;}};o.concat(T);export function f(n){return T[1];}',
  'ok includes':
    'const T=["a","b"];export function f(n){return n+Number(T.includes("a"));}',
  'ok Set has':
    'const T=new Set(["a"]);export function f(n){return n+Number(T.has("a"));}',
  'ok stringify':
    'const T={a:1};export function f(n){return n+JSON.stringify(T).length;}',
  'ok new Set':
    'const T=[1,2];export function f(n){return n+new Set(T).size;}',
  'ok regexp replace':
    'const R=/a/;export function f(n){return n+"aab".replace(R,"").length;}',
  'ok regexp param':
    'const R=/a/;function g(s){return s.replace(R,"");}export function f(n){return n+g("aab").length;}',
  'ok Math.max spread':
    'const T=[1,2];export function f(n){return n+Math.max(...T);}',
  'ok toplevel fill prims':
    'const T={};for(const [i,x] of ["a","b"].entries())T[x]=i;export function f(n){return n+T.b;}',
  'ok nested read':
    'const T={a:{b:1}};export function f(n){return n+T.a.b;}',
  'ok class consts':
    'class C{static R=[1,2];}export function f(n){return n+C.R[0];}',
  'a regular expression handed to a callback parameter':
    'const RE=/a/;export function f(n){return \'a,b\'.split(\',\').map((p)=>p.replace(RE,\'\')).join(\'\').length+n;}',
  'tables joined at load':
    'const A=[1];const B={a:A};const ALL=[...A,2];export function f(n){return n+B.a[0]+ALL[0]+A[0];}',
  'a table only a function nobody loads changes':
    'const T=[[0]];export function reset(){T.length=0;}export function f(n){return n+T.length;}',
  'a replacer and a list of keys':
    'const T={a:[0]};const KEYS=[\'a\'];export function f(n){return n+JSON.stringify(T,(k,v)=>typeof v===\'number\'?v+1:v).length+JSON.stringify(T,KEYS).length;}',
  'exported functions under reader names':
    'const M=new Map([[\'a\',1]]);const get=(k)=>M.get(k);export default {get:get,replace:get};const R=/a/;export function f(n){return n+get(\'a\')+String(n).replace(R,\'\').length;}',
  'constructor fields under reader names':
    'const M=new Map([[\'a\',1]]);class P{constructor(values){this.values=values;}}export function f(n){return n+[...M.values()][0]+new P([n]).values[0];}',
  'a sorted spread copy of a table':
    'const T=[3,1,2];const U=[...T].sort();export function f(n){return T[Math.abs(n)%3]+U.indexOf(n);}',
  'a spread copy of an object that gets another key':
    'const C={a:1,b:2};const D={...C};D.c=3;export function f(n){return n>0?C.a:C.b;}',
  'an Object.assign copy':
    'const C={a:1,b:2};const D=Object.assign({},C,{c:3});D.a=0;export function f(n){return n>0?C.a:C.b;}',
  'a table as a later argument of concat':
    'const A=[0];const T=[3,1,2];const U=A.concat(T).sort();const V=[].concat(T).reverse();export function f(n){return T[Math.abs(n)%3];}',
  'other copies of a table':
    'const T=[3,1,2];const A=T.slice().sort();const B=Array.from(T).sort();const C=T.concat(4);C.push(5);const D=structuredClone(T);D.push(1);export function f(n){return T[Math.abs(n)%3];}',
};
for (const [refused, originals] of [[true, NAMED_STATE], [false, NAMED_READS]] as const) {
  for (const [what, original] of Object.entries(originals)) {
    test(`javascript: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
      const { getRecorder } = await import('../src/lang/index.ts');
      const { loadUnit } = await import('../src/unit.ts');
      const { unit, source } = fixture(t, {
        language: 'javascript',
        source: { 'm.mjs': `${original}\n` },
        targets: { f: { params: [['n', INT]], returns: INT } },
        port: DOUBLE.port,
      });
      const recorder = await getRecorder('javascript');
      const result = await recorder.run({
        unit: loadUnit(unit),
        unitDir: unit,
        sourceRoot: source,
        calls: [1, 2, 3].map((n) => ({ id: String(n), target: 'f', args: [n] })),
        hashSeed: 1,
        coverage: false,
        timeoutMs: 5000,
        memoryMb: 1024,
      });
      if (refused) {
        assert.ok(result.effects.some((effect) => effect.kind === 'module-state'), JSON.stringify(result));
      } else {
        assert.deepEqual(result.effects, []);
      }
    });
  }
}
test('a table that another file fills on import is refused only when a call changes it', async (t) => {
  const { recorder } = await import('../src/lang/javascript.ts');
  const { loadUnit } = await import('../src/unit.ts');
  for (const [body, refused] of [['return T[1].k + n;', false], ['return (T[1].k += n);', true]] as const) {
    const { unit, source } = fixture(t, {
      language: 'javascript',
      source: {
        'm.mjs': `import { T, A } from './t.mjs';\nA.push({ k: 0 });\nexport function f(n) { ${body} }\n`,
        't.mjs': 'export const T = [0];\nexport const A = T;\n',
      },
      targets: { f: { params: [['n', INT]], returns: INT } },
      port: DOUBLE.port,
    });
    const { effects } = await recorder.run({
      unit: loadUnit(unit),
      unitDir: unit,
      sourceRoot: source,
      calls: [{ id: '0', target: 'f', args: [1] }],
      hashSeed: 1,
      coverage: true,
      timeoutMs: 5000,
      memoryMb: 1024,
    });
    assert.equal(effects.length > 0, refused, JSON.stringify(effects));
  }
});
const PUT = 'function put(a,k,v){a[k]=v;}';
/** State that reading the source does not see and the comparison around a call does. */
const RUNTIME_STATE: Record<string, string> = {
  'a has put on an array under a computed name': `${PUT}const T=[];export function f(n){const a=[];put(a,"has",(l)=>l.push(1));return n+Number(a.has(T)>5000);}`,
  'a replace put on an object under a computed name': `${PUT}const R=/a/;export function f(n){const o={};put(o,"replace",(r)=>(r.k=(r.k??0)+1));return n+Number(o.replace(R,"")>5000);}`,
  'a has added by defineProperties':
    'const T=[];export function f(n){const a=[];Object.defineProperties(a,{has:{value:(l)=>l.push(1)}});return n+Number(a.has(T)>5000);}',
  'a has given by setPrototypeOf':
    'const T=[];export function f(n){const a=[];Object.setPrototypeOf(a,{has:(l)=>l.push(1)});return n+Number(a.has(T)>5000);}',
  'a has built by fromEntries':
    'const T=[];export function f(n){const a=[];Object.assign(a,Object.fromEntries([["has",(l)=>l.push(1)]]));return n+Number(a.has(T)>5000);}',
  'a property of a function in a table':
    'const T={g(){return 1;}};export function f(n){const g=T.g;g.k=(g.k??0)+1;return n+Number(g.k>5000);}',
  'a property of a function in a Map':
    'const M=new Map([["a",()=>1]]);export function f(n){const g=M.get("a");g.k=(g.k??0)+1;return n+Number(g.k>5000);}',
  'an object that is a key of a Map':
    'const K={k:0};const M=new Map([[K,1]]);export function f(n){let s=0;for(const k of M.keys()){k.k+=1;s=k.k;}return n+Number(s>5000);}',
  'a g regular expression in a table': 'const O={r:/\\d/g};export function f(n){return O.r.test("1a1a1a1a1")?n:n;}',
  'a tagged template': 'const T=[];function g(s,l){return l.push(1);}export function f(n){return n+Number(g`x${T}`>5000);}',
  'a bound function in an object':
    'const T=[];function h(){return this.push(1);}const b=h.bind(T);const o={at:b};export function f(n){return n+Number(o.at(0)>5000);}',
  'an alias that freeze returns':
    'const S=new Set([1]);const A=Object.freeze(S);A.add({k:0});export function f(n){for(const x of S){if(typeof x==="object")x.k+=1;}return n;}',
  'an element of a table built by a function that calls itself':
    'function g(v){if(v===1){return g({k:0});}return v;}const T=Array.from([0,1],g);export function f(n){const b=T[1];b.k+=1;return n+Number(b.k>5000);}',
  'a change that only shows between two calls':
    'const T=[0];export function f(n){setTimeout(()=>{T[0]+=1;},0);return n;}',
  'a change after the last call': 'let k=0;export function f(n){setTimeout(()=>{k+=1;},20);return n;}',
  'a property that no listing shows':
    'const T=[];export function f(n){Object.defineProperty(T,Symbol.for("s"),{value:n,writable:true,configurable:true});return n;}',
  'the order of a Set':
    'const S=new Set([1,2]);export function f(n){S.delete(1);S.add(1);return n;}',
  'the bytes of a typed array': 'const B=new Uint8Array(4);export function f(n){B[0]+=1;return n;}',
  'the time of a Date': 'const D=new Date(0);export function f(n){D.setTime(D.getTime()+1);return n;}',
  'a var declared inside a block': 'if(true){var k=0;}export function f(n){k+=1;return n;}',
  'a Proxy that does not change':
    'const P=new Proxy({a:1},{});export function f(n){return n+P.a;}',
  // Objects of a type outside the listed ones: the comparison cannot see all of their state.
  'runtime objects held in constants':
    'const U=new URL("http://a.test/?y=1");const B=Buffer.from("abc");const W=new Uint8Array([1]);export function f(n){Buffer.from("zz");return n+U.href.length+B[0]+W[0];}',
  'an error held in a constant': 'const E=new Error("x");export function f(n){return n+Number(E.stack.length>0);}',
};
/** Originals that other rules once refused and that keep no state. */
const RUNTIME_READS: Record<string, string> = {
  'a property that holds a string under a method name':
    'const LIST=["a"];export function f(s){const r={};r.map=s;return LIST.map((c)=>c).length;}',
  'a table of functions under computed names':
    'const ADD="add";const CODES=["a"];const H={[ADD]:(x)=>x+1};export function f(s){return (H[s]??Number)(1)+(CODES.includes(s)?1:0);}',
  'a sorted table of suffixes':
    'const SUF=["ed","ing"].sort((a,b)=>b.length-a.length);export function f(s){return SUF.some((x)=>String(s).endsWith(x))?1:0;}',
  'an object made from a prototype':
    'const P=Object.create(Error.prototype);const T=[1,2];export function f(n){return n+Number(T.includes(1));}',
  'an export inside an object':
    'const M=new Map([["a",1]]);const all=()=>[...M.keys()];export const api={all};export function f(n){return n+all().length;}',
  'names that a CommonJS file never reaches':
    'const A=[1];export function f(n){return n+A[0];}',
};
for (const [refused, originals] of [[true, RUNTIME_STATE], [false, RUNTIME_READS]] as const) {
  for (const [what, original] of Object.entries(originals)) {
    test(`javascript: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
      const { effects, executed } = await recorded(t, { 'm.mjs': `${original}\n` }, false);
      if (!refused) {
        assert.deepEqual(effects, []);
        assert.ok(executed);
      } else {
        assert.ok(effects.some((effect) => effect.kind === 'module-state'), JSON.stringify(effects));
      }
    });
  }
}
/** A counter behind a getter, which no property shows. */
const HIDDEN_CELL = 'function make(){let k=0;return {get zero(){k+=1;return 0;}};}const cell=make();';
const PY_CELL =
  'def make():\n    k = 0\n\n    class Cell:\n        @property\n        def zero(self):\n            nonlocal k\n            k += 1\n            return 0\n\n    return Cell()\n\n\n';
/** What only the load does with a value, and what a call can still reach of it. */
const LOAD_CODE: { what: string; refused: boolean; files: Record<string, string> }[] = [
  ...Object.entries({
    'a helper object used by a top-level initializer':
      'const e=new TextEncoder();const T=Array.from(e.encode("abc"));export function f(n){return T[n%3]+n;}',
    'a table that a function of the load fills':
      'const T=[];function fill(){for(let i=0;i<4;i+=1)T.push(i);}fill();export function f(n){return T[n&3];}',
    'a value that only a static initializer names':
      'const u=new URL("http://a.test/abc");class A{static P=u.pathname.length;}export function f(n){return n+A.P;}',
    'a TypeScript-like table of plain functions': 'const T={add:(n)=>n+1};export function f(n){return T.add(n);}',
  }).map(([what, source]) => ({ what, refused: false, files: { 'm.mjs': source } })),
  ...Object.entries({
    'a private static filled from a module value':
      `${HIDDEN_CELL}class A{static #c=cell;static zero(){return A.#c.zero;}}export function f(n){return n+A.zero();}`,
    'a load function that a call runs after all':
      'const seen=new WeakSet();const K={};const box={};box["ma"+"p"]=(g)=>{Object.defineProperty(box,"z",{get:g});return [];};const L=box.map(()=>(seen.has(K)?1:(seen.add(K),0)));export function f(n){return n+L.length+box.z*0;}',
    'an object that holds the value': `${HIDDEN_CELL}const o={};o.c=cell;export function f(n){return n+o.c.zero;}`,
    'a property of import.meta under another name': 'const m=import.meta;export function f(n){m.k=n;return n;}',
    'a property put on a function of the runtime': 'export function f(n){const a=Math.abs;a.k=(a.k??0)+1;return n;}',
  }).map(([what, source]) => ({ what, refused: true, files: { 'm.mjs': source } })),
];
for (const { what, refused, files } of LOAD_CODE) {
  test(`javascript: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
    const { effects } = await recorded(t, files, false);
    if (refused) {
      assert.ok(effects.some((effect) => effect.kind === 'module-state'), JSON.stringify(effects));
    } else {
      assert.deepEqual(effects, []);
    }
  });
}
/** TypeScript originals: the texts of their functions are those without the types. */
const TYPED_ORIGINALS: [string, boolean, string][] = [
  ['typed functions, classes and a generic arrow', false, 'class V{private readonly n:number;constructor(n:number){this.n=n;}public plus(k:number):number{return this.n+k;}}const same=<T,>(v:T):T=>v;export function f(n:number):number{return same<number>(new V(n).plus(1) as number);}'],
  ['a counter that a typed closure keeps', true, 'const T:{add:(n:number)=>number}={add:(()=>{let k:number=0;return (n:number):number=>{k+=1;return n;};})()};export function f(n:number):number{return T.add(n) as number;}'],
];
for (const [what, refused, original] of TYPED_ORIGINALS) {
  test(`typescript: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
    for (const coverage of [true, false]) {
      const { effects } = await recorded(t, { 'm.ts': original }, coverage);
      assert.equal(effects.some((effect) => effect.kind === 'module-state'), refused, JSON.stringify(effects));
    }
  });
}
const PY_STATELESS: [string, boolean, string][] = [
  ['values that only the load uses', false, 'import io\n\nBUF = io.StringIO("abc")\nSIZE = len(BUF.getvalue())\n\n\ndef f(n):\n    return n + SIZE\n'],
  ['a table that a function of the load fills', false, 'T = []\n\n\ndef fill():\n    for i in range(4):\n        T.append(i)\n\n\nfill()\n\n\ndef f(n):\n    return T[n & 3]\n'],
  [
    'a NewType, an itemgetter, a combined flag and a decorated inner function',
    false,
    'from enum import Flag, auto\nfrom functools import wraps\nfrom operator import itemgetter\nfrom typing import NewType\n\nU = NewType("U", int)\nsecond = itemgetter(1)\n\n\nclass K(Flag):\n    A = auto()\n    B = auto()\n\n\ndef twice(fn):\n    @wraps(fn)\n    def inner(n):\n        return fn(fn(n))\n\n    return inner\n\n\n@twice\ndef g(n):\n    return n + 1\n\n\ndef f(n):\n    return U(second((0, g(n)))) + (K.A | K.B).value\n',
  ],
  ['a cache that the standard library fills', false, 'import base64\n\n\ndef f(n):\n    return n + len(base64.b85encode(b"abcd"))\n'],
  ['a cache of the standard library that the original writes', true, 'import base64\n\n\ndef f(n):\n    m = base64\n    m._b85chars2 = [n]\n    return n\n'],
  [
    'an attribute on a combined flag',
    true,
    'from enum import Flag, auto\n\n\nclass K(Flag):\n    A = auto()\n    B = auto()\n\n\ndef f(n):\n    c = K.A | K.B\n    c.seen = getattr(c, "seen", 0) + 1\n    return n\n',
  ],
  ['an exception kept in the module', true, 'E = ValueError("a")\n\n\ndef f(n):\n    e = E\n    e.__cause__ = KeyError(n)\n    return n\n'],
  [
    'a generator made while loading',
    true,
    `${PY_CELL}C = make()\nG = (C.zero for _ in iter(int, 1))\n\n\ndef f(n):\n    return n + next(G)\n`,
  ],
];
for (const [what, refused, original] of PY_STATELESS) {
  test(`python: ${what} is ${refused ? 'refused' : 'read'}`, async (t) => {
    const { recorder } = await import('../src/lang/python.ts');
    const { loadUnit } = await import('../src/unit.ts');
    const { unit, source } = fixture(t, {
      language: 'python',
      source: { 'm.py': original },
      targets: { f: { params: [['n', INT]], returns: INT } },
      port: DOUBLE.port,
    });
    const { effects } = await recorder.run({
      unit: loadUnit(unit),
      unitDir: unit,
      sourceRoot: source,
      calls: [1, 2, 3].map((n) => ({ id: String(n), target: 'f', args: [n] })),
      hashSeed: 1,
      coverage: false,
      timeoutMs: 5000,
      memoryMb: 1024,
    });
    assert.equal(effects.some((effect) => effect.kind === 'module-state'), refused, JSON.stringify(effects));
  });
}
test('the comparison names the file and the top-level name, leaves the sources alone and adds no gap', async (t) => {
  const files = {
    'm.cjs': '\'use strict\'\nconst { bump } = require(\'./s.cjs\');\nmodule.exports.f = function f(n) {\n  return bump(n);\n};\nif (module.exports) return;\nconst never = 1;\n',
    's.cjs':
      'for (var i = 0; i < 1; i += 1) {}\nconst [seen] = [[]];\nconst o = { has(l) { return l.push(1); } };\nmodule.exports.bump = (n) => n + Number(o.has(seen) > 5000);\n',
  };
  for (const coverage of [true, false]) {
    const { effects, gaps, source } = await recorded(t, files, coverage);
    assert.deepEqual([...new Set(effects.map((effect) => `${effect.via} ${effect.file}: ${effect.detail}`))], [
      'runtime s.cjs: s.cjs seen changed',
    ]);
    // Only the return that the file takes early leaves a line without a call.
    assert.ok(gaps.every((gap) => gap.file === 'm.cjs' && gap.line >= 6), JSON.stringify(gaps));
    for (const [file, text] of Object.entries(files)) {
      assert.equal(readFileSync(join(source, file), 'utf8'), text);
    }
  }
});
/** A port whose state is in a second file, in a shape the source check does not know. */
const KEEPING_PORT = `import { o } from "./state.ts";
const T: string[] = [];
export function f(n: number): number {
  return n + Number(o.has(T) > 5000);
}
`;
const KEEPING_HELPER = `export const o = {
  has(l: string[]): number {
    l.push("x");
    return l.length;
  },
};
`;
test('module state that the port changes fails replay and shows in diff', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': '/** @param {number} n */\nexport function f(n) {\n  return n;\n}\n' },
    targets: { f: { params: [['n', INT]], returns: INT } },
    port: KEEPING_PORT,
  });
  write(join(unit, 'src', 'state.ts'), KEEPING_HELPER);
  record(unit);
  const report = gate(unit);
  assert.equal(report.passed, false);
  assert.equal(outcomes(report)['replay'], 'fail', JSON.stringify(report.checks));
  assert.ok(detailsOf(report, 'replay').some((line) => line.includes('src/port.ts T changed')), JSON.stringify(report.checks));
  const compared = cli(['diff', unit]);
  assert.equal(compared.status, 1, compared.stdout + compared.stderr);
  assert.match(compared.stdout, /ModuleState/);
});
for (const [what, port, said] of [
  ['a change that runs after the reply', 'let k = 0;\nexport function f(n: number): number {\n  setTimeout(() => {\n    k += 1;\n  }, 20);\n  return n;\n}\n', 'k changed'],
  ['a Proxy in a constant', 'const P = new Proxy({ a: 0 }, {});\nexport function f(n: number): number {\n  return n + P.a;\n}\n', 'holds a Proxy'],
] as const) {
  test(`diff reports ${what} of a port`, (t) => {
    const { unit } = fixture(t, {
      language: 'javascript',
      source: { 'm.mjs': '/** @param {number} n */\nexport function f(n) {\n  return n;\n}\n' },
      targets: { f: { params: [['n', INT]], returns: INT } },
      port,
    });
    record(unit, [['f', 1]]);
    const compared = cli(['diff', unit]);
    assert.equal(compared.status, 1, compared.stdout + compared.stderr);
    assert.ok(compared.stdout.includes(said), compared.stdout);
  });
}
test('a port cannot put a load hook in front of the one that watches it', (t) => {
  const { unit } = fixture(t, {
    language: 'javascript',
    source: { 'm.mjs': '/** @param {number} n */\nexport function f(n) {\n  return n;\n}\n' },
    targets: { f: { params: [['n', INT]], returns: INT } },
    port: 'import Module from "node:module";\nModule.registerHooks({});\nexport function f(n: number): number {\n  return n;\n}\n',
  });
  record(unit, [['f', 1]]);
  const compared = cli(['diff', unit]);
  assert.equal(compared.status, 1, compared.stdout + compared.stderr);
  assert.match(compared.stdout, /may not use module\.registerHooks/);
});
