// What port code is kept from at run time, for the port of a unit and of an application (references/engine.md
// sections 7.3 and 11.1). It imports nothing of the engine: the port of an application loads it too.
import Module, { syncBuiltinESMExports } from 'node:module';

/** Ways from `process` to a builtin, to native code or to another process. */
const BLOCKED = [
  'getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', 'kill', '_kill', '_debugProcess', 'execve',
];

/** The permission model restricts neither signals nor these lookups, so the worker takes them away. */
export function sealProcess(): void {
  for (const name of BLOCKED) {
    const refuse = (): never => {
      throw new Error(`port code may not use process.${name}`);
    };
    Object.defineProperty(process, name, { value: refuse, writable: false, configurable: false });
  }
  Object.defineProperty(process, 'mainModule', { value: undefined, writable: false, configurable: false });
  // A load hook of the port could strip what the module state is watched with.
  for (const name of ['register', 'registerHooks']) {
    const refuse = (): never => {
      throw new Error(`port code may not use module.${name}`);
    };
    Object.defineProperty(Module, name, { value: refuse, writable: false, configurable: false });
  }
  // Named imports of `node:process` and `node:module` follow the objects only after this.
  syncBuiltinESMExports();
}
