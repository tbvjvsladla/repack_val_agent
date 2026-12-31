function fail(name: string, message: string): never {
  const error = new Error(message);
  error.name = name;
  throw error;
}

function represent(bytes: Uint8Array): string {
  const quote = bytes.includes(39) && !bytes.includes(34) ? '"' : "'";
  let text = 'b' + quote;
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    if (char === quote || char === '\\') text += '\\' + char;
    else if (char === '\t') text += '\\t';
    else if (char === '\n') text += '\\n';
    else if (char === '\r') text += '\\r';
    else if (byte < 32 || byte >= 127) text += '\\x' + byte.toString(16).padStart(2, '0');
    else text += char;
  }
  return text + quote;
}

function ascii(value: string | Uint8Array): Uint8Array {
  if (typeof value !== 'string') return value;
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 127) fail('ValueError', 'string argument should contain only ASCII characters');
    bytes[i] = code;
  }
  return bytes;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decode(data: Uint8Array, strict: boolean): Uint8Array {
  const out: number[] = [];
  let quad = 0;
  let pads = 0;
  let left = 0;
  let padding = false;
  if (strict && data.length > 0 && data[0] === 61) fail('Error', 'Leading padding not allowed');
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] as number;
    if (byte === 61) {
      padding = true;
      if (quad >= 2) {
        pads += 1;
        if (quad + pads >= 4) {
          if (strict && i + 1 < data.length) fail('Error', 'Excess data after padding');
          return Uint8Array.from(out);
        }
      }
      continue;
    }
    const value = ALPHABET.indexOf(String.fromCharCode(byte));
    if (value < 0) {
      if (strict) fail('Error', 'Only base64 data is allowed');
      continue;
    }
    if (strict && padding) fail('Error', 'Discontinuous padding not allowed');
    pads = 0;
    if (quad === 0) {
      quad = 1;
      left = value;
    } else if (quad === 1) {
      quad = 2;
      out.push(((left << 2) | (value >> 4)) & 255);
      left = value & 15;
    } else if (quad === 2) {
      quad = 3;
      out.push(((left << 4) | (value >> 2)) & 255);
      left = value & 3;
    } else {
      quad = 0;
      out.push(((left << 6) | value) & 255);
      left = 0;
    }
  }
  if (quad === 1) {
    fail('Error', `Invalid base64-encoded string: number of data characters (${(out.length / 3) * 4 + 1}) cannot be 1 more than a multiple of 4`);
  }
  if (quad !== 0) fail('Error', 'Incorrect padding');
  return Uint8Array.from(out);
}

export function b64decode(s: string | Uint8Array, altchars: Uint8Array | null | undefined, validate: boolean | undefined): Uint8Array {
  let data = ascii(s);
  if (altchars !== undefined && altchars !== null) {
    if (altchars.length !== 2) fail('AssertionError', represent(altchars));
    const [plus, slash] = altchars;
    data = data.map((byte) => (byte === slash ? 47 : byte === plus ? 43 : byte));
  }
  return decode(data, validate ?? false);
}
