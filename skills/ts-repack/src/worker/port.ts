// The worker that imports `<unit>/src/port.ts` and calls its exports.
import { loadPort } from './load-port.ts';
import { serve } from './serve.ts';

await serve(loadPort);
