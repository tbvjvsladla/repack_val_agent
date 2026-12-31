// The positions of the arguments of a call (references/engine.md section 6): a parameter and, in it, every
// field of a `record` and item of a `tuple`, however deep. What relates values relates two of these.
import type { Encoded, TypeDecl } from './schema.ts';

/** Where a value lies in the arguments: the parameter, then tuple indexes and record field names. */
export type Path = readonly (number | string)[];

export interface Slot {
  path: Path;
  /** One of the types of the position: a `union` gives a slot for each of its arms. */
  decl: TypeDecl;
}

/** The types a declaration stands for: itself, or the arms of a `union`. */
export function armsOf(decl: TypeDecl): TypeDecl[] {
  return decl.kind === 'union' ? decl.anyOf.flatMap(armsOf) : [decl];
}

function inside(decl: TypeDecl, path: Path): Slot[] {
  const here = armsOf(decl).map((arm) => ({ path, decl: arm }));
  switch (decl.kind) {
    case 'tuple':
      return [...here, ...decl.items.flatMap((item, index) => inside(item, [...path, index]))];
    case 'record':
      return [...here, ...decl.fields.flatMap((field) => inside(field.type, [...path, field.name]))];
    default:
      return here;
  }
}

/** The positions inside a `record` or a `tuple` that hold no further ones, each with its whole declaration. */
export function leavesOf(decl: TypeDecl, path: Path = []): { path: Path; decl: TypeDecl }[] {
  switch (decl.kind) {
    case 'tuple':
      return decl.items.flatMap((item, index) => leavesOf(item, [...path, index]));
    case 'record':
      return decl.fields.flatMap((field) => leavesOf(field.type, [...path, field.name]));
    default:
      return [{ path, decl }];
  }
}

export function slotsOf(types: readonly TypeDecl[]): Slot[] {
  return types.flatMap((type, index) => inside(type, [index]));
}

/**
 * The value with `leaf` at the path. A record field that the value lacks and the path goes through is made
 * with `absent`.
 */
function put(value: Encoded, decl: TypeDecl, path: Path, leaf: Encoded, absent: (type: TypeDecl) => Encoded): Encoded {
  const [step, ...rest] = path;
  if (step === undefined) {
    return leaf;
  }
  if (decl.kind === 'tuple' && typeof step === 'number') {
    const items = (value as { $tuple: Encoded[] }).$tuple;
    return { $tuple: items.with(step, put(items[step] as Encoded, decl.items[step] as TypeDecl, rest, leaf, absent)) };
  }
  const entries = new Map((value as { $object: [string, Encoded][] }).$object);
  const fields = (decl as TypeDecl & { kind: 'record' }).fields;
  const type = fields.find((field) => field.name === step)?.type as TypeDecl;
  const old = entries.has(step as string) || rest.length === 0 ? (entries.get(step as string) as Encoded) : absent(type);
  entries.set(step as string, put(old, type, rest, leaf, absent));
  return {
    $object: fields.flatMap((field): [string, Encoded][] => {
      const item = entries.get(field.name);
      return item === undefined ? [] : [[field.name, item]];
    }),
  };
}

/** The arguments with `leaf` in the slot. */
export function placed(
  types: readonly TypeDecl[],
  args: Encoded[],
  slot: Slot,
  leaf: Encoded,
  absent: (type: TypeDecl) => Encoded,
): Encoded[] {
  const [index, ...rest] = slot.path as [number, ...Path];
  return args.with(index, put(args[index] as Encoded, types[index] as TypeDecl, rest, leaf, absent));
}

/** Whether neither position holds the other. */
export function apart(left: Path, right: Path): boolean {
  return left.slice(0, right.length).some((step, index) => step !== right[index]);
}
