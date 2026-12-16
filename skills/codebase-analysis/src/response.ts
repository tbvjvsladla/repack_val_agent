import type { Args } from './commands.ts'

export function response(state: string, items: unknown[] = [], extra: Record<string, unknown> = {}) {
  return { state, items, returned: items.length, total: items.length, remaining: 0, truncated: false,
    next: null, excluded_proposals: 0, unresolved: 0, limits: { chars: 15000 }, ...extra }
}

export function render(result: unknown, format: unknown) {
  const json = JSON.stringify(result)
  const text = format === 'md' ? '```json\n' + json + '\n```' : json
  if (text.length > 15000) throw new Error('Response exceeds 15000 characters')
  return text
}

// Totals refer to the suffix requested by this cursor. Keep enough room for
// Markdown fences even when the caller changes format between pages.
export function page<T>(args: Args, state: string, rows: T[], extra: Record<string, unknown> = {},
                        describe: (row: T) => unknown = row => row) {
  const cursor = String(args.cursor ?? '0')
  const [start, offset = 0] = cursor.split('.').map(Number)
  if (!/^\d+(\.\d+)?$/.test(cursor) || start > rows.length || (offset && start === rows.length))
    throw new Error('Invalid cursor')
  const limit = Number(args.limit ?? (args.query ? 10 : 20))
  const total = rows.length - start
  const items: unknown[] = []
  function result(partial?: number) {
    const remaining = total - items.length
    const next = partial ? start + '.' + partial : remaining ? String(start + items.length) : null
    return response(state, items, { ...extra, total, remaining, next, truncated: next !== null,
      limits: { chars: 15000, items: limit } })
  }
  let size = 0
  while (items.length < Math.min(total, limit)) {
    const item = describe(rows[start + items.length])
    const json = JSON.stringify(item)
    size += json.length + Number(items.length > 0)
    items.push(item)
    const current = result()
    if (!offset && size + JSON.stringify({...current,items:[]}).length + 13 <= 15000) continue
    items.pop()
    if (items.length) break

    // Even a single source line or identifier may exceed the full budget.
    // Concatenate json_fragment strings in cursor order, then parse once.
    if (offset >= json.length) throw new Error('Invalid cursor')
    let length = Math.min(12000, json.length - offset)
    while (length > 0) {
      const end = offset + length
      items.push({ json_fragment: json.slice(offset, end), offset, complete: end === json.length })
      const fragment = result(end < json.length ? end : undefined)
      if (JSON.stringify(fragment).length + 13 <= 15000) return fragment
      items.pop()
      length = Math.floor(length / 2)
    }
    throw new Error('Response metadata exceeds character limit')
  }
  return result()
}
