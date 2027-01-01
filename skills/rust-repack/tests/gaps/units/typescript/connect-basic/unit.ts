export function slug(text: string): string {
  return text.toLowerCase().replaceAll(" ", "-");
}

export function title(...parts: string[]): string {
  return slug(parts.join(" "));
}

export const HANDLERS = { slug };
