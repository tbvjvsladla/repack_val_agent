import '../../src/guard.ts'
import { withServer } from '../mcp-client.ts'
import { run } from './scenarios.ts'

await withServer(run)
