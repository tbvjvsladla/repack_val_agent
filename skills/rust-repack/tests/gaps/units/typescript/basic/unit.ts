export function mark(items: string[]): number {
  for (let index = 0; index < items.length; index++) {
    items[index] = `${items[index]}!`
  }
  return items.length
}

export function longest(items: string[]): number {
  let best = 0
  for (const item of items) {
    if (item.length > best) best = item.length
  }
  return best
}

export function checkedDiv(num: number, den: number): number {
  if (den === 0) throw new RangeError('division by zero!')
  return num / den
}

export function circleArea(radius: number): number {
  return radius * radius * 2.5
}

export function negate(value: number): number {
  return -value
}
