function siftdown(heap: number[], start: number, pos: number): void {
  const item = heap[pos] as number;
  while (pos > start) {
    const parentpos = (pos - 1) >> 1;
    const parent = heap[parentpos] as number;
    if (item < parent) {
      heap[pos] = parent;
      pos = parentpos;
      continue;
    }
    break;
  }
  heap[pos] = item;
}

export function heappush(heap: number[], item: number): void {
  heap.push(item);
  siftdown(heap, 0, heap.length - 1);
}
