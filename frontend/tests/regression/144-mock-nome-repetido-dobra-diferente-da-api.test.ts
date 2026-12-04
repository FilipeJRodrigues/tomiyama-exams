/**
 * Erro: o mock de `POST /requirement-profiles` confere o nome repetido com `foldText` (NFD, tira
 * todo `\p{M}`, `toLocaleLowerCase`), não com o `fold_name` da API (NFKD, tira só os caracteres
 * de classe combinante ≠ 0, `casefold`), que a própria correção da 4b passou a imitar em
 * `foldName` (`src/lib/text.ts`) só para a ordem. Com "Perfil Straße" gravado, o mock cria
 * "Perfil Strasse" (202), e com "Perfil ﬁnal" (ligadura) cria "Perfil final"; a API recusa os
 * dois com 409 "Já existe um perfil de requisitos com este nome". Ao contrário, com
 * "Perfil ⭐️" (estrela com o seletor de variação U+FE0F, classe 0) o mock recusa "Perfil ⭐"
 * com 409, e a API o cria (202). O modo simulado responde diferente do backend.
 * Esperado: o mock recusa e aceita os mesmos nomes que a API (`check_name_available` em
 * `backend/src/domain/requirement_profiles.py`, com `fold_name` de `backend/src/domain/names.py`;
 * conferido no Python do backend: Straße/Strasse e ﬁnal/final dobram igual, ⭐️/⭐ não).
 * Issue: #144 (etapa 4b)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApiUrl } from '../../src/api/client';
import { encodeMockToken } from '../../src/auth/mockToken';
import { MOCK_PROFILE_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';

const TAKEN = 'Já existe um perfil de requisitos com este nome';

let db: MockDb;

/** The ready profile ("Perfil do Sensei") renamed; the copying one out, so the limit has room. */
function storedNamed(name: string) {
  db.requirementProfiles = db.requirementProfiles.filter(
    (profile) => profile.id !== MOCK_PROFILE_IDS.copying,
  );
  const ready = db.requirementProfiles.find((profile) => profile.id === MOCK_PROFILE_IDS.ready);
  if (!ready) throw new Error('sem o perfil pronto');
  ready.name = name;
}

async function create(name: string) {
  const examiner = encodeMockToken({
    sub: 'examiner-sub',
    email: 'examiner@example.com',
    'cognito:groups': ['admin'],
  });
  const response = await fetch(buildApiUrl(TEST_API_URL, '/requirement-profiles'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${examiner}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return { status: response.status, json: (await response.json()) as { message?: string } };
}

describe('mock de "Novo perfil": nome repetido como a API dobra (contrato, #144)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 3, 12) });
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn017 "Perfil Strasse" com "Perfil Straße" gravado: 409, como a API (casefold)', async () => {
    storedNamed('Perfil Straße');
    const result = await create('Perfil Strasse');
    expect(result.status).toBe(409);
    expect(result.json.message).toBe(TAKEN);
    expect(db.requirementProfiles.map((profile) => profile.name)).toEqual(['Perfil Straße']);
  });

  it('rn017 "Perfil final" com "Perfil ﬁnal" (ligadura) gravado: 409, como a API (NFKD)', async () => {
    storedNamed('Perfil ﬁnal');
    const result = await create('Perfil final');
    expect(result.status).toBe(409);
    expect(result.json.message).toBe(TAKEN);
    expect(db.requirementProfiles).toHaveLength(1);
  });

  it('rn017 "Perfil ⭐" com "Perfil ⭐️" (seletor de variação) gravado: 202, como a API', async () => {
    storedNamed('Perfil ⭐️');
    const result = await create('Perfil ⭐');
    expect(result.status).toBe(202);
    expect(db.requirementProfiles.map((profile) => profile.name)).toEqual([
      'Perfil ⭐️',
      'Perfil ⭐',
    ]);
  });

  it('guarda: acentos e caixa continuam repetidos ("perfil do sensei" e "PÉRFIL DO SENSEI")', async () => {
    storedNamed('Perfil do Sensei');
    for (const name of ['perfil do sensei', 'PÉRFIL DO SENSEI', 'principal']) {
      const result = await create(name);
      expect(result.status).toBe(409);
      expect(result.json.message).toBe(TAKEN);
    }
    expect(db.requirementProfiles).toHaveLength(1);
  });
});
