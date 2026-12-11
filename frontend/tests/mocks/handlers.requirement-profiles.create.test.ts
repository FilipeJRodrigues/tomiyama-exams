/**
 * Simulated "Novo perfil" and "Retomar cópia" (#144, step 4b) follow `create_profile` and
 * `resume_copy` of `handlers/requirement_profiles.py` (`plan_new_profile`, `check_can_resume` in
 * `domain/requirement_profiles.py`): the 202 with the profile copying, its copy advancing on each
 * read, and every refusal in the order of the API (RN017, § 3.2.1).
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient, type ApiClient } from '../../src/api/client';
import {
  createRequirementProfile,
  getRequirementProfile,
  listRequirementProfiles,
  resumeRequirementProfileCopy,
} from '../../src/api/queries';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_MASTER_EMAIL } from '../../src/auth/mockConstants';
import {
  MOCK_PROFILE_IDS,
  createMockDb,
  mockCopiedRequirementId,
  mockRequirements,
  type MockDb,
} from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';

const LIMIT = 'Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro.';
const NAME_TAKEN = 'Já existe um perfil de requisitos com este nome';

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

function stored(id: string) {
  const profile = db.requirementProfiles.find((item) => item.id === id);
  if (!profile) throw new Error(`sem o perfil ${id}`);
  return profile;
}

/** Only the ready "Perfil do Sensei" besides the main one: room for one more profile. */
function withRoom() {
  db.requirementProfiles = db.requirementProfiles.filter(
    (profile) => profile.id !== MOCK_PROFILE_IDS.copying,
  );
  db.requirements = db.requirements.filter((item) => item.profile_id !== MOCK_PROFILE_IDS.copying);
}

beforeEach(() => {
  use(createMockDb({ requirementProfiles: true }));
});

describe('simulated POST /requirement-profiles', () => {
  it('rn017 answers 202 with the new profile copying from the main one, and lists it', async () => {
    use(createMockDb());
    const api = await apiAs('examiner');
    const created = await createRequirementProfile(api, { name: '  Perfil de inverno  ' });
    expect(created).toMatchObject({
      name: 'Perfil de inverno',
      is_main: false,
      status: 'COPYING',
      source_profile_id: 'main',
      copied_items: null,
      total_items: null,
      copy_stalled: false,
      delete_updated_at: null,
      delete_stalled: false,
    });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.created_at).toBe(created.copy_updated_at);
    const listed = await listRequirementProfiles(api);
    expect(listed.map((profile) => [profile.name, profile.status])).toEqual([
      ['Principal', 'READY'],
      ['Perfil de inverno', 'COPYING'],
    ]);
  });

  it('rn017 the copy of the new profile advances on each read and ends READY with every item', async () => {
    use(createMockDb());
    const api = await apiAs('master');
    const created = await createRequirementProfile(api, {
      name: 'Perfil de inverno',
      source_profile_id: 'main',
    });
    let read = await getRequirementProfile(api, created.id);
    expect(read).toMatchObject({ status: 'COPYING', copied_items: 8 });
    while (read.status === 'COPYING') read = await getRequirementProfile(api, created.id);
    expect(read).toMatchObject({
      status: 'READY',
      copied_items: mockRequirements.length,
      total_items: mockRequirements.length,
    });
    const copies = db.requirements.filter((item) => item.profile_id === created.id);
    expect(copies.map((item) => item.id).sort()).toEqual(
      mockRequirements.map((item) => mockCopiedRequirementId(created.id, item.id)).sort(),
    );
  });

  it('rn017 copies another ready profile when it is the source', async () => {
    withRoom();
    const api = await apiAs('examiner');
    const created = await createRequirementProfile(api, {
      name: 'Cópia do Sensei',
      source_profile_id: MOCK_PROFILE_IDS.ready,
    });
    expect(created.source_profile_id).toBe(MOCK_PROFILE_IDS.ready);
    await getRequirementProfile(api, created.id);
    const first = db.requirements.find((item) => item.profile_id === created.id);
    expect(first?.id.slice(8)).toBe(mockRequirements[0]?.id.slice(8));
    expect(db.requirements.some((item) => item.id === first?.id && item !== first)).toBe(false);
  });

  it('rn017 refuses a name already used, without case and accents, "Principal" included', async () => {
    withRoom();
    const api = await apiAs('examiner');
    for (const name of ['perfil do senséi', 'PERFIL DO SENSEI', 'principal', 'Prínçipal']) {
      expect(await failure(createRequirementProfile(api, { name }))).toEqual([409, NAME_TAKEN]);
    }
    expect(db.requirementProfiles).toHaveLength(1);
  });

  it('rn017 refuses a 4th profile, whatever the status of the others; the limit wins over the name', async () => {
    const api = await apiAs('master');
    // The copying one counts, its copy going on or stalled, and one being deleted too.
    for (const change of [
      () => undefined,
      () => {
        stored(MOCK_PROFILE_IDS.copying).copy_stalled = true;
      },
      () => {
        stored(MOCK_PROFILE_IDS.ready).status = 'DELETING';
      },
    ]) {
      change();
      expect(await failure(createRequirementProfile(api, { name: 'Outro' }))).toEqual([409, LIMIT]);
    }
    expect(await failure(createRequirementProfile(api, { name: 'Perfil do Sensei' }))).toEqual([
      409,
      LIMIT,
    ]);
    expect(db.requirementProfiles).toHaveLength(2);
  });

  it('refuses a source that does not exist, is being deleted or is still copying, before the limit', async () => {
    const api = await apiAs('examiner');
    expect(
      await failure(createRequirementProfile(api, { name: 'Outro', source_profile_id: 'nenhum' })),
    ).toEqual([404, 'Perfil de origem não encontrado']);
    expect(
      await failure(
        createRequirementProfile(api, {
          name: 'Outro',
          source_profile_id: MOCK_PROFILE_IDS.copying,
        }),
      ),
    ).toEqual([409, 'O perfil de origem ainda está sendo copiado. Aguarde o fim da cópia.']);
    stored(MOCK_PROFILE_IDS.ready).status = 'DELETING';
    expect(
      await failure(
        createRequirementProfile(api, { name: 'Outro', source_profile_id: MOCK_PROFILE_IDS.ready }),
      ),
    ).toEqual([409, 'O perfil de origem está sendo excluído. Escolha outro perfil.']);
  });

  it('answers 400 for the body and the fields, before anything else', async () => {
    const api = await apiAs('examiner');
    const cases: [unknown, string][] = [
      [[], 'Corpo da requisição inválido: envie um objeto JSON'],
      [{}, 'Campo obrigatório: Nome'],
      [{ name: '   ' }, 'Campo obrigatório: Nome'],
      [{ name: 5 }, 'Nome: valor inválido'],
      [{ name: 'á'.repeat(61) }, 'Nome: máximo de 60 caracteres'],
      [{ name: 'Outro', source_profile_id: 7 }, 'Perfil de origem: valor inválido'],
      [
        { name: 'Outro', source_profile_id: 'x'.repeat(65) },
        'Perfil de origem: máximo de 64 caracteres',
      ],
    ];
    for (const [body, message] of cases) {
      expect(await failure(api.post('/requirement-profiles', body))).toEqual([400, message]);
    }
    // 60 characters with accents fit (code points, as the API counts them).
    withRoom();
    expect(await createRequirementProfile(api, { name: 'á'.repeat(60) })).toMatchObject({
      status: 'COPYING',
    });
  });

  it('is for examiners only (403 for a guardian, 401 without a token)', async () => {
    expect(await failure(createRequirementProfile(await apiAs('guardian'), { name: 'X' }))).toEqual(
      [403, 'Esta área é dos examinadores'],
    );
    const [status] = await failure(createRequirementProfile(await apiAs(null), { name: 'X' }));
    expect(status).toBe(401);
  });
});

describe('simulated POST /requirement-profiles/{id}/copy', () => {
  it('rn017 resumes a stalled copy: 202, a new sign of life, and the copy goes on', async () => {
    const summer = stored(MOCK_PROFILE_IDS.copying);
    summer.copy_stalled = true;
    summer.copy_updated_at = '2026-11-20T12:01:00+00:00';
    const api = await apiAs('examiner');
    const resumed = await resumeRequirementProfileCopy(api, MOCK_PROFILE_IDS.copying);
    expect(resumed).toMatchObject({ status: 'COPYING', copy_stalled: false, copied_items: 8 });
    expect(resumed.copy_updated_at).not.toBe('2026-11-20T12:01:00+00:00');
    expect(await getRequirementProfile(api, MOCK_PROFILE_IDS.copying)).toMatchObject({
      copied_items: 16,
    });
  });

  it('refuses a copy going on, a ready profile (the main one too), one being deleted and an unknown id', async () => {
    const api = await apiAs('master');
    expect(await failure(resumeRequirementProfileCopy(api, MOCK_PROFILE_IDS.copying))).toEqual([
      409,
      'A cópia deste perfil está em andamento. Aguarde.',
    ]);
    for (const id of [MOCK_PROFILE_IDS.ready, 'main']) {
      expect(await failure(resumeRequirementProfileCopy(api, id))).toEqual([
        409,
        'A cópia deste perfil já terminou',
      ]);
    }
    stored(MOCK_PROFILE_IDS.copying).status = 'DELETING';
    expect(await failure(resumeRequirementProfileCopy(api, MOCK_PROFILE_IDS.copying))).toEqual([
      409,
      'O perfil está sendo excluído',
    ]);
    expect(await failure(resumeRequirementProfileCopy(api, 'nenhum'))).toEqual([
      404,
      'Perfil de requisitos não encontrado',
    ]);
  });

  it('the browser simulation starts with the copy of "Perfil de verão" stalled', async () => {
    use(createMockDb({ requirementProfiles: true, stalledCopy: true }));
    const listed = await listRequirementProfiles(await apiAs('examiner'));
    expect(listed.map((profile) => [profile.name, profile.status, profile.copy_stalled])).toEqual([
      ['Principal', 'READY', false],
      ['Perfil de verão', 'COPYING', true],
      ['Perfil do Sensei', 'READY', false],
    ]);
    // Without the option the copy goes on, as the 4a tests expect.
    use(createMockDb({ requirementProfiles: true }));
    expect(stored(MOCK_PROFILE_IDS.copying).copy_stalled).toBe(false);
  });
});
