export function append(items, x) {
  items.push(x);
  return items;
}

export function largest(items) {
  return items.length === 0 ? 0 : Math.max(...items);
}
