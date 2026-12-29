// The block `enable` appends to an original file and how it is taken out again (references/engine.md section 10).

// Bytes are handled as latin1 text, which maps each byte to one character and back without loss.
const BLOCK_START = /^(#|\/\/) >>> ts-repack ([a-z0-9][a-z0-9_-]*)( no-eol)?\r?$/gm;

/**
 * Appends a marker block around `body`. A file that did not end with a newline gets one, and the
 * start line says so, so that `stripMarker` can give back the original bytes.
 */
export function appendMarker(bytes: Uint8Array, comment: '#' | '//', unit: string, body: string): Uint8Array {
  const noEol = bytes.length > 0 && bytes.at(-1) !== 10;
  const start = `${comment} >>> ts-repack ${unit}${noEol ? ' no-eol' : ''}`;
  const lines = `${start}\n${body}${body === '' || body.endsWith('\n') ? '' : '\n'}${comment} <<< ts-repack ${unit}\n`;
  return Buffer.concat([bytes, Buffer.from(`${noEol ? '\n' : ''}${lines}`)]);
}

/** The bytes without any marker block; a start line without its end line is left as it is. */
export function stripMarker(bytes: Uint8Array): Uint8Array {
  let text = Buffer.from(bytes).toString('latin1');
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
  return Buffer.from(text, 'latin1');
}
