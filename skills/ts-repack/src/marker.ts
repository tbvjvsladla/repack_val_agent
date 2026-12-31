// The blocks `enable` puts into an original file and how they are taken out again (references/engine.md section 10).

// Bytes are handled as latin1 text, which maps each byte to one character and back without loss.
const BLOCK_START = /^(#|\/\/) >>> ts-repack ([a-z0-9][a-z0-9_-]*)( no-eol)?\r?$/gm;
const BOM = '\u00ef\u00bb\u00bf';

/** A file as latin1 text with its byte order mark apart: the first line starts after the mark. */
function split(bytes: Uint8Array): [string, string] {
  const text = Buffer.from(bytes).toString('latin1');
  return text.startsWith(BOM) ? [BOM, text.slice(BOM.length)] : ['', text];
}

/** The byte at which the line after `count` line ends starts; the end of the file when there are fewer. */
export function lineOffset(bytes: Uint8Array, count: number): number {
  const [mark, text] = split(bytes);
  const ends = /\r\n|\r|\n/g;
  let position = 0;
  for (let line = 0; line < count; line += 1) {
    if (ends.exec(text) === null) {
      return bytes.length;
    }
    position = ends.lastIndex;
  }
  return mark.length + position;
}

/**
 * Puts a marker block around `body` in at the byte `at`, the start of a line, or at the end of the file. A file
 * that did not end with a newline gets one before a block at its end, and the start line says so, so that
 * `stripMarker` can give back the original bytes.
 */
export function appendMarker(bytes: Uint8Array, comment: '#' | '//', unit: string, body: string, at = bytes.length): Buffer {
  const noEol = at === bytes.length && at > split(bytes)[0].length && bytes.at(-1) !== 10;
  const start = `${comment} >>> ts-repack ${unit}${noEol ? ' no-eol' : ''}`;
  const lines = `${start}\n${body}${body === '' || body.endsWith('\n') ? '' : '\n'}${comment} <<< ts-repack ${unit}\n`;
  return Buffer.concat([bytes.subarray(0, at), Buffer.from(`${noEol ? '\n' : ''}${lines}`), bytes.subarray(at)]);
}

/** Whether a line of the file starts a block, with or without its end. */
export function hasMarker(bytes: Uint8Array): boolean {
  return split(bytes)[1].search(BLOCK_START) >= 0;
}

/** The bytes without any marker block; a start line without its end line is left as it is. */
export function stripMarker(bytes: Uint8Array): Uint8Array {
  const [bom, original] = split(bytes);
  let text = original;
  // From the last block to the first, so that the earlier positions stay valid.
  for (const match of [...text.matchAll(BLOCK_START)].toReversed()) {
    const [, comment, unit, noEol] = match;
    const end = `\n${comment} <<< ts-repack ${unit}`;
    const found = text.indexOf(`${end}\n`, match.index);
    const atEof = text.endsWith(end) ? text.length - end.length : -1;
    const position = found >= 0 ? found : atEof;
    if (position < 0) {
      continue;
    }
    const from = noEol === undefined ? match.index : match.index - 1;
    text = text.slice(0, from) + text.slice(position + end.length + 1);
  }
  return Buffer.from(bom + text, 'latin1');
}
