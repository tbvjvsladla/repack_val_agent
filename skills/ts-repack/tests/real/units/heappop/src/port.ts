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

function siftup(heap: number[], pos: number): void {
  const end = heap.length;
  const start = pos;
  const item = heap[pos] as number;
  let child = 2 * pos + 1;
  while (child < end) {
    const right = child + 1;
    if (right < end && !((heap[child] as number) < (heap[right] as number))) child = right;
    heap[pos] = heap[child] as number;
    pos = child;
    child = 2 * pos + 1;
  }
  heap[pos] = item;
  siftdown(heap, start, pos);
}

export function heappop(heap: number[]): number {
  const last = heap.pop();
  if (last === undefined) {
    const error = new Error('index out of range');
    error.name = 'IndexError';
    throw error;
  }
  if (heap.length > 0) {
    const top = heap[0] as number;
    heap[0] = last;
    siftup(heap, 0);
    return top;
  }
  return last;
}
