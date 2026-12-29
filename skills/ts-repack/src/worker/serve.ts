// The worker side of the line protocol: requests on stdin, replies on fd 3.
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Call, CoverageGap, Effect } from '../lang/types.ts';
import type { LoadRequest, Reply, Request } from '../protocol.ts';
import type { Observation } from '../schema.ts';

/** What a loaded worker does with the requests after `load`. */
export interface Handlers {
  call(call: Call): Promise<{ observation: Observation; effects: Effect[] }>;
  end(): Promise<CoverageGap[]>;
}

type Body = Reply extends infer R ? (R extends Reply ? Omit<R, 'nonce'> : never) : never;

/** Answers requests until `end`, then leaves even if the loaded code still has timers. */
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
  let handlers: Handlers | null = null;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const request = JSON.parse(line) as Request;
    if (request.op === 'load') {
      nonce = request.nonce;
      try {
        handlers = await load(request);
      } catch (error: unknown) {
        reply({ op: 'error', message: String(error) });
        continue;
      }
      reply({ op: 'ready' });
    } else if (handlers === null) {
      throw new Error(`'${request.op}' before a successful load`);
    } else if (request.op === 'call') {
      reply({ op: 'result', id: request.id, ...(await handlers.call(request)) });
    } else {
      reply({ op: 'done', gaps: await handlers.end() });
      break;
    }
  }
  exit(0);
}
