// The resident process behind a connected Python original (references/engine.md section 10):
// `serve.ts <unit-dir> <reply fd>`. Requests are JSON lines on stdin, replies JSON lines on the reply fd.
// It is started under the permissions of the port worker and calls the port the way that worker does.
import { writeSync } from 'node:fs';
import { lineSplitter, type LoadRequest, type Request } from '../protocol.ts';
import { loadPort } from '../worker/load-port.ts';
import type { Handlers } from '../worker/serve.ts';

const channel = Number(process.argv[3]);
// The port shares these globals; keep the originals.
const exit = process.exit.bind(process);
const stringify = JSON.stringify;

function reply(body: object): void {
  const bytes = Buffer.from(`${stringify(body)}\n`);
  let written = 0;
  while (written < bytes.length) {
    written += writeSync(channel, bytes, written);
  }
}

// The port may end its own process; say why before it is gone.
let leaving = false;
const ended = (reason: string): void => {
  if (!leaving) {
    leaving = true;
    reply({ op: 'ended', reason: reason.slice(0, 500) });
  }
};
process.on('uncaughtException', (error: unknown) => {
  ended(`an exception outside the call: ${String(error)}`);
  exit(1);
});
process.on('exit', (code) => ended(`process.exit(${code})`));

const split = lineSplitter();
let handlers: Handlers | null = null;
for await (const chunk of process.stdin.setEncoding('utf8')) {
  for (const line of split(chunk as string)) {
    const request = JSON.parse(line) as Request;
    if (request.op === 'load') {
      try {
        handlers = await loadPort(request as LoadRequest);
      } catch (error: unknown) {
        reply({ op: 'error', message: String(error) });
        continue;
      }
      reply({ op: 'ready' });
    } else if (request.op === 'call' && handlers !== null) {
      const { observation } = await handlers.call(request);
      reply({ op: 'result', id: request.id, observation });
    }
  }
}
// The caller closed its end: nothing is left to answer, whatever the port still has pending.
leaving = true;
exit(0);
