import { describe, expect, it } from 'vitest';

import {
  compareByName,
  compareCodePoints,
  foldName,
  foldText,
  matchesQuery,
} from '../../src/lib/text';

describe('name search', () => {
  it('drops accents and case', () => {
    expect(foldText('Élida Ramos')).toBe('elida ramos');
    expect(foldText('JOÃO Araújo')).toBe('joao araujo');
    expect(foldText('Çé')).toBe('ce');
  });

  it.each([
    ['Fábio Lima', 'fabio', true],
    ['Fábio Lima', 'FÁBIO', true],
    ['Ana Souza', '  ana   souza ', true],
    ['Ana Souza', 'souza', true],
    ['Ana Souza', 'bruno', false],
    ['Ana Souza', '', true],
    ['Ana Souza', '   ', true],
  ])('"%s" matches "%s": %s', (name, query, expected) => {
    expect(matchesQuery(name, query)).toBe(expected);
  });
});

/**
 * The order of the API (`name_sort_key`, `backend/src/domain/names.py`): each expected order
 * below is the one Python gives (`sorted(names, key=lambda n: name_sort_key(n, id))`).
 */
describe('order of the API by name', () => {
  function sortByName(names: readonly string[]): string[] {
    return names
      .map((name) => ({ name, id: 'x' }))
      .sort(compareByName)
      .map((item) => item.name);
  }

  it('folds as fold_name: NFKD without combining marks, then casefold', () => {
    expect(foldName('Álvaro')).toBe('alvaro');
    expect(foldName('JOÃO Araújo')).toBe('joao araujo');
    expect(foldName('Straße')).toBe('strasse');
    expect(foldName('ΣΟΦΟΣ')).toBe('σοφοσ');
    expect(foldName('ﬁnal Ⅻ')).toBe('final xii');
    // The variation selector of an emoji has combining class 0: it stays, as in Python.
    expect(foldName('❤\ufe0f')).toBe('❤\ufe0f');
    expect(foldName('1\u20e3')).toBe('1\u20e3');
  });

  it.each([
    [
      ['Perfil - novo', 'Perfil (antigo)'],
      ['Perfil (antigo)', 'Perfil - novo'],
    ],
    [
      ['_treino', '1 treino'],
      ['1 treino', '_treino'],
    ],
    [
      ['beta', 'Zélia', 'zelia', 'Álvaro', 'alvaro', 'Alvaro'],
      ['Alvaro', 'alvaro', 'Álvaro', 'beta', 'Zélia', 'zelia'],
    ],
    [
      ['Straße', 'strasse', 'STRASSE', 'strasze'],
      ['STRASSE', 'Straße', 'strasse', 'strasze'],
    ],
    [
      ['❤\ufe0fb', '❤a', '❤\ufe0f verão', '❤ verão'],
      ['❤ verão', '❤a', '❤\ufe0f verão', '❤\ufe0fb'],
    ],
    [
      ['🥋 judô', '\ufffd judô', '\uff71 judô'],
      ['\uff71 judô', '\ufffd judô', '🥋 judô'],
    ],
    [
      ['ﬁnal', 'fim', 'Ⅻ', 'xii', 'xiii'],
      ['fim', 'ﬁnal', 'xii', 'Ⅻ', 'xiii'],
    ],
    [
      ['Ação', 'Acao', 'ação', 'AÇÃO', 'acao'],
      ['Acao', 'AÇÃO', 'Ação', 'acao', 'ação'],
    ],
  ])('%j in the order of the API: %j', (names, expected) => {
    expect(sortByName(names)).toEqual(expected);
  });

  it('a name equal in everything goes by the id, by code point', () => {
    const items = [
      { name: 'Perfil', id: 'b' },
      { name: 'Perfil', id: 'B' },
      { name: 'Perfil', id: 'a' },
    ];
    expect([...items].sort(compareByName).map((item) => item.id)).toEqual(['B', 'a', 'b']);
  });

  it('compares by code point: a character above U+FFFF comes after U+FFFD', () => {
    expect(compareCodePoints('\ufffd', '🥋')).toBe(-1);
    expect(compareCodePoints('🥋', '\ufffd')).toBe(1);
    expect(compareCodePoints('🥋', '🥌')).toBe(-1);
    expect(compareCodePoints('a', 'ab')).toBe(-1);
    expect(compareCodePoints('ab', 'ab')).toBe(0);
  });
});
