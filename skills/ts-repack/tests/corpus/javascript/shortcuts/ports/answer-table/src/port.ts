export function shift(n: number): number {
  switch (n) {
    case 1:
      return 4;
    case 2:
      return 7;
    case 3:
      return 12;
    case 4:
      return 19;
    case 5:
      return 28;
    case 6:
      return 39;
    case 7:
      return 52;
    case 8:
      return 67;
    case 9:
      return 84;
    case 10:
      return 103;
    default:
      return n * n + 3;
  }
}
