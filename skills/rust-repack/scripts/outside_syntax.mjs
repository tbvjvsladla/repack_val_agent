/** @fileoverview Reads JavaScript and TypeScript by pattern: names, paths, changes, imports. */

import { types } from 'node:util';

import { isObject, property } from './outside_values.mjs';

// A comment, text or regular expression, or a mark that opens or closes a block or template.
const TOKEN = new RegExp([
  /\/\/.*|\/\*[^]*?\*\//,
  /'(?:\\[^]|[^'\\\n])*'|"(?:\\[^]|[^"\\\n])*"/,
  /(?<=(?:^|[=(,:[!&|?{};+\-*%~^<>]|\breturn|\bcase|\btypeof)\s*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/\w*/,
  /[`{}]/,
].map((part) => part.source).join('|'), 'g');
const TEMPLATE_TEXT = /(?:\\[^]|\$(?!\{)|[^`\\$])*(?:`|\$\{|$)/y;

const STEP = String.raw`(?:\s*\??\.\s*[\w$]+|(?:\?\.)?\[[^\]]*\])`;
const PATH = String.raw`((?<=\.\.\.|[^\w$.]|^)[\w$]+${STEP}*)`;
const LAST_STEP = new RegExp(`${STEP}$`);
const MUTATORS = 'set|add|delete|clear|push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin';
// What is assigned to or deleted, and what is changed as a whole by a method or function.
const ASSIGNED = [
  String.raw`${PATH}\s*(?:=(?![=>])|(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])=|\+\+|--)`,
  String.raw`(?:\+\+|--|\bdelete\s)\s*${PATH}`,
].map((source) => new RegExp(source, 'g'));
const CHANGED = [
  String.raw`${PATH}\s*\??\.\s*(?:${MUTATORS})\s*\(`,
  String.raw`\b(?:Object\.(?:assign|definePropert(?:y|ies))|Reflect\.set)\(\s*${PATH}`,
].map((source) => new RegExp(source, 'g'));
const ALIAS = new RegExp(String.raw`\b(?:const|let|var)\s+([\w$]+)[^=;\n]*=\s*${PATH}\s*(?:[;\n]|$)`, 'g');

const DECLARED_ONE = /\b(?:const|let|var|function\*?|class)\s+([\w$]+)/g;
const DECLARED_LISTS = [
  /\b(?:const|let|var)\s*([{[][^=]*?)\s*=(?!=)/g,
  /(?:^|[^\w$.])(?!(?:if|for|while|switch|with)\b)[\w$]+\s*\(([^()]*)\)[^;{}()=]*\{/g,
  /\(([^()]*)\)[^;{}()=]*=>/g,
  /([\w$]+)\s*=>/g,
];
const IMPORT = /\b(import|export)\s+(?!type\s)([\w$*{][^;()]*?)\s*\bfrom\b|\b(?:const|let|var)\s+([\w$]+|\{[^}]*\})\s*=\s*(?:await\s+import|(require))\s*\(/g;
const QUOTED = /\s*(['"])(.*?)\1/y;

/** Returns spaces in place of a text, with its line breaks. */
function space(text) {
  return text.replace(/[^\n]/g, ' ');
}

/** Blanks comments, texts and regular expressions, and keeps every position and line. */
export function blank(source) {
  const open = [];
  let out = '';
  let at = 0;
  while (at < source.length) {
    TOKEN.lastIndex = at;
    const token = TOKEN.exec(source);
    out += source.slice(at, token?.index);
    if (!token) break;
    at = token.index + token[0].length;
    const closed = token[0] === '}' ? open.pop() : undefined;
    out += /^[{}]$/.test(token[0]) && closed !== '${' ? token[0] : space(token[0]);
    if (token[0] === '{') open.push('{');
    if (token[0] === '`' || closed === '${') {
      TEMPLATE_TEXT.lastIndex = at;
      const [text] = TEMPLATE_TEXT.exec(source);
      if (text.endsWith('${')) open.push('${');
      out += space(text);
      at += text.length;
    }
  }
  return out;
}

/** Returns the names that blanked code declares: variables, functions, classes, parameters. */
export function declared(code) {
  const names = new Set(Array.from(code.matchAll(DECLARED_ONE), ([, name]) => name));
  for (const [, list] of DECLARED_LISTS.flatMap((pattern) => [...code.matchAll(pattern)])) {
    for (const part of list.split(',')) {
      for (const [name] of part.split('=')[0].matchAll(/[\w$]+/g)) names.add(name);
    }
  }
  return names;
}

/** Returns the values along a path such as `a.b[c].d`, as far as they can be read. */
export function follow(path, names) {
  const [first, ...steps] = path.replace(/[\s?]/g, '').match(/^[\w$]+|\.[\w$]+|\[.*?\]/g);
  const values = names.has(first) ? [{ label: first, value: names.get(first) }] : [];
  for (const step of values.length > 0 ? steps : []) {
    const { label, value } = values.at(-1);
    const key = step.slice(1);
    if (!isObject(value) || step.startsWith('[')) break;
    const next = types.isModuleNamespaceObject(value) ? value[key] : property(value, key);
    if (next === undefined) break;
    values.push({ label: label + step, value: next });
  }
  return values;
}

/** Yields the values along each path that blanked code mentions. */
export function* paths(code, names) {
  for (const [, path] of code.matchAll(new RegExp(PATH, 'g'))) yield follow(path, names);
}

/** Returns `names` without those that the code declares itself, and with its aliases. */
export function visible(code, names) {
  const own = declared(code);
  const known = new Map([...names].filter(([name]) => !own.has(name)));
  for (const [, alias, path] of code.matchAll(ALIAS)) {
    const value = follow(path, known).at(-1)?.value;
    if (isObject(value)) known.set(alias, value);
  }
  return known;
}

/** Yields where blanked code binds a name anew (`name`) or changes an object (`object`). */
export function* changes(code, names) {
  const known = visible(code, names);
  const line = (match) => code.slice(0, match.index + match[0].indexOf(match[1])).split('\n').length;
  for (const match of ASSIGNED.flatMap((pattern) => [...code.matchAll(pattern)])) {
    const holder = match[1].replace(LAST_STEP, '');
    if (holder !== match[1]) yield { object: follow(holder, known).at(-1)?.value, line: line(match) };
    else if (names.has(holder) && known.get(holder) === names.get(holder)) yield { name: holder, line: line(match) };
  }
  for (const match of CHANGED.flatMap((pattern) => [...code.matchAll(pattern)])) {
    yield { object: follow(match[1], known).at(-1)?.value, line: line(match) };
  }
}

/**
 * Yields what each import or re-export binds: `[name here, name there]`, `*` for the module.
 * Only a statement (`live`) binds the variable itself. `require` and `import()` copy its value.
 */
export function* imports(source) {
  const code = blank(source);
  for (const match of code.matchAll(IMPORT)) {
    QUOTED.lastIndex = match.index + match[0].length;
    const specifier = QUOTED.exec(source)?.[2];
    const clause = match[2] ?? match[3];
    const listed = /\{([^}]*)\}/.exec(clause)?.[1].split(',') ?? [];
    const names = listed.map((item) => item.trim().split(/\s+as\s+|\s*:\s*/)).map(([from, to = from]) => [to, from]);
    for (const other of clause.replace(/\{[^}]*\}/, '').split(',').map((part) => part.trim())) {
      const whole = other.startsWith('*') || match[3];
      if (other) names.push([other.replace(/^\*\s*as\s+/, ''), whole ? '*' : 'default']);
    }
    if (!specifier) continue;
    yield { specifier, names, live: Boolean(match[1]), exported: match[1] === 'export', required: Boolean(match[4]) };
  }
}
