// The characters and the pieces that generated strings are built from (references/engine.md section 6).

/** ASCII punctuation, all of it. */
const PUNCTUATION = Array.from('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');
/** What one language or another counts as white space or a line end. */
const SPACES = Array.from(' \t\n\r\u000b\f\u001c\u001f\u0085\u00a0\u1680\u2000\u2028\u2029\u202f\u3000\ufeff');
/** The first and last code points of each encoded length, and around the surrogates. */
const ENCODING_EDGES = Array.from('\u007f\u0080\u07ff\u0800\ud7ff\ue000\ufffd\uffff\u{10000}\u{10ffff}');
/** Decimal digits outside ASCII: Arabic-Indic, Devanagari, fullwidth, mathematical. */
const OTHER_DIGITS = Array.from('\u0661\u0669\u096b\uff11\uff19\u{1d7d9}²½');
/** Characters whose upper, lower and title case forms are not all alike or not one character each. */
const UNEVEN_CASE = Array.from(
  '\u01c4\u01c5\u01c6\u01c7\u01c8\u01c9\u01ca\u01cb\u01cc\u01f1\u01f2\u01f3\u10d0\u1c90\ufb01\ufb03\u0149\u0130\u0131\u00df\u1e9e\u03a3\u03c2\u1fb3',
);
const LETTERS_AND_DIGITS = Array.from('abcdefxyzABCDEFXYZ0123456789');

const SPECIAL = [...ENCODING_EDGES, ...OTHER_DIGITS, ...UNEVEN_CASE];
/** Tried one by one with every original. */
const SINGLES = [...ENCODING_EDGES, ...OTHER_DIGITS.slice(0, 3), ...UNEVEN_CASE.slice(0, 3), '\u10d0', '\ufb01'];
const GENERAL = [...LETTERS_AND_DIGITS, ...PUNCTUATION, ...SPACES, ...Array.from('éİßı한글😀\u0301')];
/** Integer constants up to this may also be the code of a character the original compares with. */
const LAST_CODE_POINT = 0x10ffff;
/** Strings of the length of a number constant are made up to this length. */
const MAX_CONSTANT_LENGTH = 300;

/** What one original gives to strings: its own characters, the same with their neighbors, and its words. */
export interface Lexicon {
  own: string[];
  characters: string[];
  words: string[];
}

function isSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff;
}

export function lexiconOf(constants: readonly (string | number)[]): Lexicon {
  const codes = new Set<number>();
  const words = new Set<string>(wordsOf(constants));
  for (const constant of constants) {
    if (typeof constant === 'string') {
      for (const character of constant) {
        codes.add(character.codePointAt(0) as number);
      }
    } else if (Number.isInteger(constant)) {
      // A rune, a byte or a code unit is written as a number; a small number is also a text of its own.
      if (constant >= 9 && constant <= LAST_CODE_POINT) {
        codes.add(constant);
      }
      words.add(String(constant));
    }
  }
  const own = [...codes].filter((code) => !isSurrogate(code)).map((code) => String.fromCodePoint(code));
  const characters = new Set<string>();
  for (const code of codes) {
    for (const neighbor of [code - 1, code, code + 1]) {
      if (neighbor >= 0 && neighbor <= LAST_CODE_POINT && !isSurrogate(neighbor)) {
        characters.add(String.fromCodePoint(neighbor));
      }
    }
  }
  return { own, characters: [...characters], words: [...words] };
}

type Random = () => number;

function pick<T>(random: Random, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

function repeat<T>(length: number, make: () => T): T[] {
  return Array.from({ length }, make);
}

/** A length that is short more often than not, up to 20. */
function textLength(random: Random): number {
  return Math.floor(random() * (random() < 0.5 ? 5 : 21));
}

/**
 * A random text. It is drawn from all characters, from those of the original, from the special ones, from
 * a few characters only so that they meet again, or joined from the words of the original and numbers.
 */
export function randomText(random: Random, lexicon: Lexicon): string {
  const own = lexicon.own.length > 0 ? lexicon.own : LETTERS_AND_DIGITS;
  const near = lexicon.characters.length > 0 ? lexicon.characters : LETTERS_AND_DIGITS;
  const all = [...GENERAL, ...SPECIAL, ...lexicon.characters];
  const shape = Math.floor(random() * 6);
  if (shape === 0) {
    return repeat(textLength(random), () => pick(random, GENERAL)).join('');
  }
  if (shape === 1) {
    return repeat(textLength(random), () => {
      const from = random();
      return pick(random, from < 0.6 ? own : from < 0.8 ? near : LETTERS_AND_DIGITS);
    }).join('');
  }
  if (shape === 2) {
    return repeat(textLength(random), () => pick(random, random() < 0.6 ? SPECIAL : all)).join('');
  }
  if (shape === 3) {
    // Mostly its own characters and one or two others, so that the structures it looks for come about.
    const few = repeat(2 + Math.floor(random() * 3), () => pick(random, random() < 0.7 ? own : all));
    return repeat(textLength(random), () => pick(random, few)).join('');
  }
  const piece = (): string => {
    const kind = random();
    if (kind < 0.45 && lexicon.words.length > 0) {
      return pick(random, lexicon.words);
    }
    if (kind < 0.65) {
      return String(Math.floor(random() * 10 ** (1 + Math.floor(random() * 4))));
    }
    return kind < 0.85 ? pick(random, own) : pick(random, [...PUNCTUATION, ' ']);
  };
  if (shape === 4) {
    return repeat(1 + Math.floor(random() * 4), piece).join('');
  }
  // One piece many times, or pieces of the same kind with one separator between them.
  const separator = random() < 0.5 ? pick(random, [...PUNCTUATION, ' ']) : '';
  const first = piece();
  return repeat(2 + Math.floor(random() * 3), () => (random() < 0.5 ? first : piece())).join(separator);
}

/** The string constants and their runs of letters and digits: one text may hold several names. */
function wordsOf(constants: readonly (string | number)[]): string[] {
  const texts = constants.filter((constant) => typeof constant === 'string');
  const runs = texts.flatMap((text) => text.split(/[^\p{L}\p{N}]+/u)).filter((run) => run !== '');
  return [...new Set([...texts, ...runs])];
}

/**
 * The strings every original gets for its constants, beyond their neighbors: each character on its own,
 * words repeated, joined with each other and with a number, and texts as long as its number constants say.
 */
export function combinedWords(constants: readonly (string | number)[]): string[] {
  const words = wordsOf(constants);
  const joined = words.flatMap((word, index) => [
    `${word}${word}`,
    `1${word}`,
    `${word}1`,
    `${word}${words[(index + 1) % words.length]}`,
  ]);
  const texts = lengthsOf(constants).flatMap((length) => ['1'.repeat(length), 'a'.repeat(length)]);
  return [...new Set([...SINGLES, ...lexiconOf(constants).characters, ...joined, ...pairs(words), ...texts])];
}

/** With this few words every two of them are tried next to each other. */
const FEW_WORDS = 8;

/** Every two words side by side and with a letter between them. */
function pairs(words: string[]): string[] {
  if (words.length > FEW_WORDS) {
    return [];
  }
  return words.flatMap((left) => words.flatMap((right) => [`${left}${right}`, `a${left}${right}`, `${left}a${right}`]));
}

/** The number constants that can be a length, each with one less and one more. */
export function lengthsOf(constants: readonly (string | number)[]): number[] {
  const lengths = constants
    .filter((constant) => typeof constant === 'number')
    .filter((constant) => Number.isInteger(constant) && constant >= 2 && constant <= MAX_CONSTANT_LENGTH)
    .flatMap((length) => [length - 1, length, length + 1]);
  return [...new Set(lengths)];
}
