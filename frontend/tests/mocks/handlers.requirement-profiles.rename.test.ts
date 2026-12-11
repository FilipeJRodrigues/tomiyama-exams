/**
 * Simulated "Renomear" (#144, step 4c-1) follows `rename_profile` of
 * `handlers/requirement_profiles.py` (`check_can_rename`, `renamed`, `check_name_available` in
 * `domain/requirement_profiles.py`): the 200 with the profile under its new name, the list ordered
 * by it, and every refusal in the order of the API (RN017, § 3.2.1).
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient, type ApiClient } from '../../src/api/client';
import {
  getRequirementProfile,
  listRequirementProfiles,
  renameRequirementProfile,
} from '../../src/api/queries';
import type { RequirementProfile } from '../../src/api/types';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_MASTER_EMAIL } from '../../src/auth/mockConstants';
import { MOCK_PROFILE_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';

const NAME_TAKEN = 'Já existe um perfil de requisitos com este nome';
const NOT_FOUND = 'Perfil de requisitos não encontrado';
const MAIN_RENAME = 'O nome do perfil principal não pode ser alterado';
const DELETING = 'O perfil está sendo excluído';
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;

let db: MockDb;

function use(next: MockDb) {
  db = next;
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
}

async function apiAs(who: 'master' | 'examiner' | 'guardian' | null): Promise<ApiClient> {
  const auth = createMockAuth(null);
  if (who === 'master') {
    await auth.signIn({ email: MOCK_MASTER_EMAIL, password: 'senha-teste', role: 'examiner' });
  } else if (who) {
    await auth.signIn({ email: 'pessoa@example.com', password: 'senha-teste', role: who });
  }
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
}

async function failure(promise: Promise<unknown>): Promise<[number, string]> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return [error.status, error.message];
    throw error;
  }
  throw new Error('a requisição deveria falhar');
}

function stored(id: string): RequirementProfile {
  const profile = db.requirementProfiles.find((item) => item.id === id);
  if (!profile) throw new Error(`sem o perfil ${id}`);
  return profile;
}

async function names(api: ApiClient): Promise<string[]> {
  return (await listRequirementProfiles(api)).map((profile) => profile.name);
}

beforeEach(() => {
  use(createMockDb({ requirementProfiles: true }));
});

describe('simulated PUT /requirement-profiles/{id}', () => {
  it('rn017 answers 200 with the profile under its new name (trimmed), and lists it by that name', async () => {
    const api = await apiAs('examiner');
    expect(await names(api)).toEqual(['Principal', 'Perfil de verão', 'Perfil do Sensei']);
    const before = { ...stored(SENSEI) };
    const renamed = await renameRequirementProfile(api, SENSEI, { name: '  Álvaro  ' });
    expect(renamed).toEqual({ ...before, name: 'Álvaro' });
    expect(stored(SENSEI).name).toBe('Álvaro');
    // The main one first, then by name without case and accents: "Álvaro" before "Perfil".
    expect(await names(api)).toEqual(['Principal', 'Álvaro', 'Perfil de verão']);
    expect(await getRequirementProfile(api, SENSEI)).toMatchObject({ name: 'Álvaro' });
  });

  it('rn017 its own name in another case or accents is accepted; the same name answers 200 and writes nothing', async () => {
    const api = await apiAs('master');
    expect(await renameRequirementProfile(api, SENSEI, { name: 'PERFIL DO SENSÉI' })).toMatchObject(
      { id: SENSEI, name: 'PERFIL DO SENSÉI' },
    );
    expect(stored(SENSEI).name).toBe('PERFIL DO SENSÉI');
    const before = { ...stored(SENSEI) };
    expect(await renameRequirementProfile(api, SENSEI, { name: 'PERFIL DO SENSÉI' })).toEqual(
      before,
    );
    expect(stored(SENSEI)).toEqual(before);
  });

  it('rn017 refuses a name another profile has, without case and accents, "Principal" included', async () => {
    const api = await apiAs('examiner');
    for (const name of ['perfil de verao', 'PERFIL DE VERÃO', 'principal', 'Prínçipal']) {
      expect(await failure(renameRequirementProfile(api, SENSEI, { name }))).toEqual([
        409,
        NAME_TAKEN,
      ]);
    }
    expect(stored(SENSEI).name).toBe('Perfil do Sensei');
  });

  it('rn017 renames a profile copying, its copy going on or stalled, without moving the copy', async () => {
    const api = await apiAs('examiner');
    const copied = stored(SUMMER).copied_items;
    expect(
      await renameRequirementProfile(api, SUMMER, { name: 'Perfil de inverno' }),
    ).toMatchObject({ status: 'COPYING', copied_items: copied, name: 'Perfil de inverno' });
    stored(SUMMER).copy_stalled = true;
    expect(await renameRequirementProfile(api, SUMMER, { name: 'Perfil de outono' })).toMatchObject(
      { status: 'COPYING', copy_stalled: true, name: 'Perfil de outono' },
    );
  });

  it('rn017 never renames the main profile (403, the master too), before anything else', async () => {
    for (const who of ['master', 'examiner'] as const) {
      const api = await apiAs(who);
      expect(await failure(renameRequirementProfile(api, 'main', { name: 'Outro' }))).toEqual([
        403,
        MAIN_RENAME,
      ]);
      // Before the body.
      expect(await failure(api.put('/requirement-profiles/main', []))).toEqual([403, MAIN_RENAME]);
    }
  });

  it('rn017 answers 404 for an unknown id (before the body) and 409 for a profile being deleted (after it)', async () => {
    const api = await apiAs('examiner');
    expect(await failure(renameRequirementProfile(api, 'nenhum', { name: 'Outro' }))).toEqual([
      404,
      NOT_FOUND,
    ]);
    expect(await failure(api.put('/requirement-profiles/nenhum', {}))).toEqual([404, NOT_FOUND]);
    stored(SENSEI).status = 'DELETING';
    expect(await failure(renameRequirementProfile(api, SENSEI, { name: 'Outro' }))).toEqual([
      409,
      DELETING,
    ]);
    expect(await failure(api.put(`/requirement-profiles/${SENSEI}`, {}))).toEqual([
      400,
      'Campo obrigatório: Nome',
    ]);
    expect(stored(SENSEI).name).toBe('Perfil do Sensei');
  });

  it('answers 400 for the body and the name', async () => {
    const api = await apiAs('examiner');
    const cases: [unknown, string][] = [
      [[], 'Corpo da requisição inválido: envie um objeto JSON'],
      [{}, 'Campo obrigatório: Nome'],
      [{ name: '   ' }, 'Campo obrigatório: Nome'],
      [{ name: null }, 'Campo obrigatório: Nome'],
      [{ name: 5 }, 'Nome: valor inválido'],
      [{ name: 'á'.repeat(61) }, 'Nome: máximo de 60 caracteres'],
    ];
    for (const [body, message] of cases) {
      expect(await failure(api.put(`/requirement-profiles/${SENSEI}`, body))).toEqual([
        400,
        message,
      ]);
    }
    // 60 characters with accents fit (code points, as the API counts them).
    expect(await renameRequirementProfile(api, SENSEI, { name: 'á'.repeat(60) })).toMatchObject({
      name: 'á'.repeat(60),
    });
  });

  it('is for examiners only (403 for a guardian, 401 without a token)', async () => {
    expect(
      await failure(renameRequirementProfile(await apiAs('guardian'), SENSEI, { name: 'X' })),
    ).toEqual([403, 'Esta área é dos examinadores']);
    const [status] = await failure(
      renameRequirementProfile(await apiAs(null), SENSEI, { name: 'X' }),
    );
    expect(status).toBe(401);
    expect(stored(SENSEI).name).toBe('Perfil do Sensei');
  });
});
