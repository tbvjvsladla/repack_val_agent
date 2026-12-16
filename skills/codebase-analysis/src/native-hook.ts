import { subscribe } from 'node:diagnostics_channel'
import { writeSync } from 'node:fs'

// Separate from stdout (MCP transport) and stderr (diagnostics).
subscribe('codebase-analysis.dlopen', message => writeSync(3, JSON.stringify(message) + '\n'))
writeSync(3, 'ready\n')
