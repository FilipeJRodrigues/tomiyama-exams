/**
 * Text without accents and case, for the name search (`Élida` matches `elida`). Same idea
 * as `fold_name` in the backend: NFD splits each accented letter into the base letter
 * plus combining marks, which are dropped.
 */
export function foldText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('pt-BR');
}

/** Whether `text` contains `query`, ignoring accents, case and extra spaces. */
export function matchesQuery(text: string, query: string): boolean {
  const needle = foldText(query).trim().replace(/\s+/g, ' ');
  if (!needle) return true;
  return foldText(text).replace(/\s+/g, ' ').includes(needle);
}

/** A mark of canonical combining class 1 (overlay) and one of class 230 (above). */
const LOW_CLASS_MARK = '\u0334';
const HIGH_CLASS_MARK = '\u0301';

const combiningCache = new Map<string, boolean>();

/**
 * Whether a character of a decomposed text has a canonical combining class other than 0, as
 * `unicodedata.combining` says in the backend. JavaScript has no property for the class (`\p{M}`
 * is another set: it takes the variation selector of an emoji, which has class 0), so this asks
 * the normalization itself: NFD puts two adjacent marks of nonzero class in class order, and
 * never moves a character of class 0. A class of 2 or more goes before the overlay mark (class
 * 1); a class of 1 goes before the acute (class 230). The character is already decomposed (it
 * comes out of NFKD), so NFD changes nothing else.
 */
function isCombining(char: string): boolean {
  let combining = combiningCache.get(char);
  if (combining === undefined) {
    combining =
      (char + LOW_CLASS_MARK).normalize('NFD') !== char + LOW_CLASS_MARK ||
      (HIGH_CLASS_MARK + char).normalize('NFD') !== HIGH_CLASS_MARK + char;
    combiningCache.set(char, combining);
  }
  return combining;
}

/** Small Cyrillic letters of old texts, folded to the letters they are forms of. */
const CYRILLIC_FOLDS = new Map<string, string>([
  ['\u1c80', '\u0432'],
  ['\u1c81', '\u0434'],
  ['\u1c82', '\u043e'],
  ['\u1c83', '\u0441'],
  ['\u1c84', '\u0442'],
  ['\u1c85', '\u0442'],
  ['\u1c86', '\u044a'],
  ['\u1c87', '\u0463'],
  ['\u1c88', '\ua64b'],
]);

/**
 * Python's `casefold` of a text already lowercased (`toLowerCase`): the full case folding of
 * Unicode differs from the lowercase only in "ß" ("ss"), the final sigma ("σ"), Cherokee (folded
 * to its capitals) and a few old Cyrillic letters, once the text went through NFKD.
 */
function foldLowercase(lower: string): string {
  let folded = '';
  for (const char of lower) {
    const code = char.codePointAt(0) ?? 0;
    if (char === 'ß') folded += 'ss';
    else if (char === 'ς') folded += 'σ';
    else if (code >= 0xab70 && code <= 0xabbf) folded += String.fromCodePoint(code - 0x97d0);
    else if (code >= 0x13f8 && code <= 0x13fd) folded += String.fromCodePoint(code - 8);
    else folded += CYRILLIC_FOLDS.get(char) ?? char;
  }
  return folded;
}

/**
 * A name without accents and case, exactly as `fold_name` in the backend
 * (`backend/src/domain/names.py`): NFKD, without the characters of nonzero combining class, then
 * Python's `casefold` ("Straße" and "STRASSE" fold alike). The order of the API is made of it.
 */
export function foldName(name: string): string {
  let stripped = '';
  for (const char of name.normalize('NFKD')) {
    if (!isCombining(char)) stripped += char;
  }
  return foldLowercase(stripped.toLowerCase());
}

/**
 * A UTF-16 code unit, moved so that comparing units compares code points (Python compares
 * strings by code point): a surrogate (part of a character above U+FFFF, an emoji) goes above
 * U+E000–U+FFFF, which come before it in UTF-16.
 */
function codePointOrderUnit(unit: number): number {
  if (unit < 0xd800) return unit;
  return unit >= 0xe000 ? unit - 0x800 : unit + 0x2000;
}

/** Compares two texts by code point, as Python compares `str` ("(" before "-", "1" before "_"). */
export function compareCodePoints(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference =
      codePointOrderUnit(a.charCodeAt(index)) - codePointOrderUnit(b.charCodeAt(index));
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

/**
 * The order of `name_sort_key` in the backend: the folded name (`foldName`), then the name as
 * written, then the id, each compared by code point. Not the collation of the language: the API
 * lists "Perfil (antigo)" before "Perfil - novo", and "1 treino" before "_treino".
 */
export function compareByName(
  a: { readonly name: string; readonly id: string },
  b: { readonly name: string; readonly id: string },
): number {
  return (
    compareCodePoints(foldName(a.name), foldName(b.name)) ||
    compareCodePoints(a.name, b.name) ||
    compareCodePoints(a.id, b.id)
  );
}
