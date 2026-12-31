// What the load of an original reads into the module values its targets read (references/engine.md
// section 8.1). The places that change a value are those of section 10 (`shared.ts`).
import ts from 'typescript';
import type { Effect } from '../types.ts';
import { Reach } from './reach.ts';
import { Flow } from './shared.ts';
import type { Sources } from './sources.ts';
import { isAssignment } from './syntax.ts';

/** The function whose call runs the node, or undefined when a statement of a file does. */
function runBy(node: ts.Node): ts.Node | undefined {
  return ts.findAncestor(node, (at) => ts.isFunctionLike(at.parent) && 'body' in at.parent && at.parent.body === at)?.parent;
}

/** The function that runs the node, else the statement of a file, or member of a class of it. */
function holderOf(node: ts.Node): ts.Node {
  const made = runBy(node);
  if (made !== undefined) {
    return made;
  }
  let child = node;
  while (!ts.isSourceFile(child.parent) && !(ts.isClassDeclaration(child.parent) && ts.isSourceFile(child.parent.parent))) {
    child = child.parent;
  }
  return child;
}

/** The expressions a call hands over: its arguments and its receiver. */
function givenTo(call: ts.CallExpression | ts.NewExpression): ts.Expression[] {
  const receiver = ts.isPropertyAccessExpression(call.expression) ? [call.expression.expression] : [];
  return [...(call.arguments ?? []), ...receiver];
}

/** What a function puts in each of its locals. */
type Assigned = ReadonlyMap<ts.Node, readonly ts.Expression[]>;

/** One function may hold the calls that fill a table by the thousand, so each is read once. */
function assignedIn(sources: Sources, made: ts.Node, known: Map<ts.Node, Assigned>): Assigned {
  const found = known.get(made);
  if (found !== undefined) {
    return found;
  }
  const assigned = new Map<ts.Node, ts.Expression[]>();
  const put = (declaration: ts.Node | undefined, value: ts.Expression | undefined): void => {
    if (declaration !== undefined && value !== undefined) {
      const values = assigned.get(declaration);
      if (values === undefined) {
        assigned.set(declaration, [value]);
      } else {
        values.push(value);
      }
    }
  };
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) {
      const loop = node.parent.parent;
      put(node, ts.isForOfStatement(loop) || ts.isForInStatement(loop) ? loop.expression : node.initializer);
    } else if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind) && ts.isIdentifier(node.left)) {
      put(sources.declarationOf(node.left), node.right);
    }
    ts.forEachChild(node, collect);
  };
  collect(made);
  known.set(made, assigned);
  return assigned;
}

/** What the function puts in the locals that the expressions use. */
function behind(sources: Sources, assigned: Assigned, given: ts.Expression[]): ts.Expression[] {
  const found: ts.Expression[] = [];
  const followed = new Set<ts.Node>();
  const follow = (node: ts.Node): void => {
    const declaration = ts.isIdentifier(node) ? sources.declarationOf(node) : undefined;
    if (declaration !== undefined && !followed.has(declaration)) {
      followed.add(declaration);
      for (const value of assigned.get(declaration) ?? []) {
        found.push(value);
        follow(value);
      }
    }
    ts.forEachChild(node, follow);
  };
  given.forEach(follow);
  return found;
}

/**
 * The code of the load that says what these module values are filled with: what changes them, and
 * what hands values to a function that does.
 */
function filledFrom(sources: Sources, flow: Flow, read: ReadonlySet<ts.Node>, known: Map<ts.Node, Assigned>): ts.Node[] {
  const pending = [...flow.sites.values()]
    .filter(({ declaration }) => read.has(declaration))
    .map(({ node }) => ({ holder: holderOf(node), whole: true }));
  const found = new Set<ts.Node>();
  const seen = { true: new Set<ts.Node>(), false: new Set<ts.Node>() };
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { holder, whole } = next;
    if (seen[`${whole}`].has(holder)) {
      continue;
    }
    seen[`${whole}`].add(holder);
    if (whole) {
      found.add(holder);
    }
    for (const call of flow.callers.get(holder) ?? []) {
      const given = givenTo(call);
      const outer = runBy(call);
      if (outer !== undefined) {
        given.push(...behind(sources, assignedIn(sources, outer, known), given));
        pending.push({ holder: outer, whole: false });
      }
      given.forEach((expression) => found.add(expression));
    }
  }
  return [...found];
}

/**
 * For each target, what the load reads outside into the module values it reads. Writes are no part
 * of it: only what the values come from is.
 */
export function importEffects(sources: Sources, traced: readonly { name: string; reach: Reach }[]): Effect[] {
  let keys = new Set(traced.flatMap(({ reach }) => [...reach.reads.keys()]));
  const known = new Map<ts.Node, Assigned>();
  for (;;) {
    const flow = new Flow(sources, keys, [], new Set(), true);
    const sites = [...flow.sites.values()];
    const changes = new Set(sites.map(({ node }) => node));
    const changed = new Set(sites.map(({ declaration }) => declaration));
    // Targets that read the same values share one reading of what fills them.
    const readings = new Map<string, Reach>();
    const ids = new Map([...changed].map((declaration, index) => [declaration, index]));
    const found: Effect[] = [];
    const wanted = new Set(keys);
    for (const { name, reach } of traced) {
      const read = new Set(reach.reads.keys());
      let filling: Reach;
      let more: ts.Node[];
      do {
        const asked = [...read].flatMap((declaration) => ids.get(declaration) ?? []).sort((a, b) => a - b).join();
        let made = readings.get(asked);
        if (made === undefined) {
          made = new Reach(sources, name, filledFrom(sources, flow, read, known), false, new Set(), changes);
          readings.set(asked, made);
        }
        filling = made;
        more = [...filling.reads.keys()].filter((declaration) => !read.has(declaration));
        more.forEach((declaration) => read.add(declaration));
      } while (more.length > 0);
      found.push(...filling.effects.flatMap((effect) => (effect.kind === 'module-state' ? [] : [{ ...effect, target: name }])));
      read.forEach((declaration) => wanted.add(declaration));
    }
    if (wanted.size === keys.size) {
      return found;
    }
    keys = wanted;
  }
}
