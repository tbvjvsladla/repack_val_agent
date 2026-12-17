import './guard.ts'
import { execute, parseCli, render } from './commands.ts'

try {
  const { name, args } = parseCli(process.argv.slice(2))
  console.log(render(await execute(name, args), args.format))
} catch (error) {
  console.error(JSON.stringify({ error: String(error).slice(0, 2000) }))
  process.exitCode = 1
}
