// The worker side of the line protocol: requests on stdin, replies on fd 3.
import { writeSync } from 'node:fs';
import type { Call, CoverageGap, Effect, Execution, Judged } from '../lang/types.ts';
import { lineSplitter, type LoadRequest, type Reply, type Request } from '../protocol.ts';
import type { Observation } from '../schema.ts';

/** What a loaded worker does with the requests after `load`. */
export interface Handlers {
  /** The files whose module state is watched. */
  watched: string[];
  call(call: Call): Promise<{ observation: Observation; effects: Effect[] }>;
  end(): Promise<{ gaps: CoverageGap[]; effects: Effect[]; execution?: Execution; comparison?: Judged }>;
}

type Body = Reply extends infer R ? (R extends Reply ? Omit<R, 'nonce'> : never) : never;

async function* requestLines(): AsyncGenerator<string> {
  const split = lineSplitter();
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    yield* split(chunk as string);
  }
}

/** Answers requests until `end`, then lets the event loop run out before it reports and leaves. */
export async function serve(load: (request: LoadRequest) => Promise<Handlers>): Promise<void> {
  // The loaded code shares these globals; keep the originals.
  const exit = process.exit.bind(process);
  const stringify = JSON.stringify;
  let nonce = '';
  const reply = (body: Body): void => {
    const bytes = Buffer.from(`${stringify({ nonce, ...body })}\n`);
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(3, bytes, written);
    }
  };
  const nextLoopEnd = process.once.bind(process);
  let handlers: Handlers | null = null;
  let ending = false;
  // The loaded code may end its own process; say so, or it would look like a limit of the run.
  let leaving = false;
  const ended = (reason: string): void => {
    if (!leaving) {
      leaving = true;
      reply({ op: 'ended', reason: reason.slice(0, 500) });
    }
  };
  process.on('uncaughtException', (error: unknown) => {
    // A stack that ran out is a limit, also outside a call: die without a word.
    leaving = error instanceof RangeError && error.message === 'Maximum call stack size exceeded';
    ended(`an exception outside the call: ${String(error)}`);
    exit(1);
  });
  process.on('exit', (code) => ended(`process.exit(${code})`));
  for await (const line of requestLines()) {
    const request = JSON.parse(line) as Request;
    if (request.op === 'load') {
      nonce = request.nonce;
      try {
        handlers = await load(request);
      } catch (error: unknown) {
        reply({ op: 'error', message: String(error) });
        continue;
      }
      reply({ op: 'ready', watched: handlers.watched });
    } else if (handlers === null) {
      throw new Error(`'${request.op}' before a successful load`);
    } else if (request.op === 'call') {
      reply({ op: 'result', id: request.id, ...(await handlers.call(request)) });
    } else {
      ending = true;
      break;
    }
  }
  if (ending && handlers !== null) {
    // What the calls left behind runs first, so that a late failure ends the process instead of being
    // dropped. Work that never ends runs into the timeout of the engine.
    process.stdin.destroy();
    await new Promise((resolve) => nextLoopEnd('beforeExit', resolve));
    reply({ op: 'done', ...(await handlers.end()) });
  }
  leaving = true;
  exit(0);
}
