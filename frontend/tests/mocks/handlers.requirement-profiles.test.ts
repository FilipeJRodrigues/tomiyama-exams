/**
 * Simulated requirement profiles (#144) follow `handlers/requirement_profiles.py` and the
 * profile rules of `handlers/requirements.py` (RN017): the list (main one first, then by name),
 * the read of one profile (a copy going on advances on each read), the items by profile, and
 * who may write them (the main profile only the admin master; a profile copying or being
 * deleted nobody), in the order of the API.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient } from '../../src/api/client';
import {
  createRequirement,
  deleteRequirement,
  getRequirementProfile,
  listRequirementProfiles,
  listRequirements,
  updateRequirement,
} from '../../src/api/queries';
import type { RequirementInput } from '../../src/api/types';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_MASTER_EMAIL } from '../../src/auth/mockConstants';
import {
  MOCK_COPY_STEP,
  MOCK_PROFILE_IDS,
  createMockDb,
  mockBelts,
  mockCopiedRequirementId,
  mockRequirementId,
  mockRequirements,
  type MockDb,
} from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';

const BRANCA_CINZA = mockBelts.find((belt) => belt.name === 'Branca/Cinza')!;
const CINZA = mockBelts.find((belt) => belt.name === 'Cinza')!;
const MARROM = mockBelts.find((belt) => belt.name === 'Marrom')!;
const MAIN_ITEM = mockRequirementId('Marrom', 3);
const READY_ITEM = mockCopiedRequirementId(MOCK_PROFILE_IDS.ready, MAIN_ITEM);
const COPYING_ITEM = mockCopiedRequirementId(
  MOCK_PROFILE_IDS.copying,
  mockRequirementId('Branca/Cinza', 1),
);

const NEW_ITEM: RequirementInput = {
  belt_id: CINZA.id,
  kind: 'THEORY',
  category: 'Vocabulário',
  description: 'Parar',
  expected_answer: 'Mate',
};

let db: MockDb;

async function apiAs(who: 'master' | 'examiner' | 'guardian' | null) {
  const auth = createMockAuth(null);
  if (who === 'master') {
    await auth.signIn({ email: MOCK_MASTER_EMAIL, password: 'senha-teste', role: 'examiner' });
  } else if (who) {
    await auth.signIn({ email: 'pessoa@example.com', password: 'senha-teste', role: who });
  }
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('a requisição deveria falhar');
}

function profileOf(id: string) {
  const profile = db.requirementProfiles.find((item) => item.id === id);
  if (!profile) throw new Error(`sem o perfil ${id}`);
  return profile;
}

function itemsOf(profileId: string) {
  return db.requirements.filter((item) => (item.profile_id ?? 'main') === profileId);
}

beforeEach(() => {
  db = createMockDb({ requirementProfiles: true });
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
});

describe('simulated GET /requirement-profiles', () => {
  it('rn017 lists the main profile first, then the others by name, ignoring case and accents', async () => {
    db.requirementProfiles.push({
      ...profileOf(MOCK_PROFILE_IDS.ready),
      id: 'perfil-alvaro',
      name: 'Álvaro',
    });
    const profiles = await listRequirementProfiles(await apiAs('examiner'));
    expect(profiles.map((profile) => profile.name)).toEqual([
      'Principal',
      'Álvaro',
      'Perfil de verão',
      'Perfil do Sensei',
    ]);
    expect(profiles[0]).toEqual({
      id: 'main',
      name: 'Principal',
      is_main: true,
      status: 'READY',
      source_profile_id: null,
      created_by: null,
      created_at: null,
      copy_updated_at: null,
      copied_items: null,
      total_items: null,
      copy_stalled: false,
      delete_updated_at: null,
      delete_stalled: false,
    });
  });

  it('rn017 orders the others as name_sort_key: by code point, then the name as written, then the id', async () => {
    const base = profileOf(MOCK_PROFILE_IDS.ready);
    db.requirementProfiles = [
      { ...base, id: 'p-novo', name: 'Perfil - novo' },
      { ...base, id: 'p-sublinhado', name: '_treino' },
      { ...base, id: 'p-antigo', name: 'Perfil (antigo)' },
      { ...base, id: 'p-numero', name: '1 treino' },
    ];
    const profiles = await listRequirementProfiles(await apiAs('examiner'));
    // The order Python gives (`sorted_profiles`, "_" before "p"); the collation of pt-BR puts
    // "_treino" first and "Perfil - novo" before "Perfil (antigo)".
    expect(profiles.map((profile) => profile.name)).toEqual([
      'Principal',
      '1 treino',
      '_treino',
      'Perfil (antigo)',
      'Perfil - novo',
    ]);
    // Same name without case and accents: the name as written, then the id.
    db.requirementProfiles = [
      { ...base, id: 'p-2', name: 'verao' },
      { ...base, id: 'p-3', name: 'Verão' },
      { ...base, id: 'p-1', name: 'Verao' },
    ];
    const twins = await listRequirementProfiles(await apiAs('examiner'));
    expect(twins.map((profile) => profile.name)).toEqual(['Principal', 'Verao', 'Verão', 'verao']);
  });

  it('a fresh simulation has only the main profile; the browser one has the two others', async () => {
    db = createMockDb();
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    const profiles = await listRequirementProfiles(await apiAs('examiner'));
    expect(profiles.map((profile) => profile.id)).toEqual(['main']);
  });

  it('is for examiners only (403 for a guardian, 401 without a token)', async () => {
    const guardian = await failure(listRequirementProfiles(await apiAs('guardian')));
    expect([guardian.status, guardian.message]).toEqual([403, 'Esta área é dos examinadores']);
    const anonymous = await failure(listRequirementProfiles(await apiAs(null)));
    expect(anonymous.status).toBe(401);
  });
});

describe('simulated GET /requirement-profiles/{id}', () => {
  it('reads one profile; an unknown id (compared exactly) is a 404', async () => {
    const api = await apiAs('examiner');
    expect(await getRequirementProfile(api, MOCK_PROFILE_IDS.ready)).toMatchObject({
      name: 'Perfil do Sensei',
      status: 'READY',
    });
    expect(await getRequirementProfile(api, 'main')).toMatchObject({ is_main: true });
    for (const id of ['nenhum', 'MAIN']) {
      const missing = await failure(getRequirementProfile(api, id));
      expect([missing.status, missing.message]).toEqual([
        404,
        'Perfil de requisitos não encontrado',
      ]);
    }
  });

  it('rn017 a copy going on advances on each read and ends READY, with the whole sheet', async () => {
    const api = await apiAs('examiner');
    const total = mockRequirements.length;
    expect(profileOf(MOCK_PROFILE_IDS.copying)).toMatchObject({
      status: 'COPYING',
      copied_items: MOCK_COPY_STEP,
      total_items: total,
    });
    expect(itemsOf(MOCK_PROFILE_IDS.copying)).toHaveLength(MOCK_COPY_STEP);

    const reads = [];
    for (;;) {
      const read = await getRequirementProfile(api, MOCK_PROFILE_IDS.copying);
      reads.push([read.status, read.copied_items]);
      if (read.status !== 'COPYING') break;
    }
    const steps = Math.ceil(total / MOCK_COPY_STEP) - 1;
    expect(reads).toHaveLength(steps);
    expect(reads.at(-1)).toEqual(['READY', total]);
    expect(reads.slice(0, -1).every(([status]) => status === 'COPYING')).toBe(true);
    // Every item of the main profile, copied once, with the same fields.
    const copies = itemsOf(MOCK_PROFILE_IDS.copying);
    expect(copies).toHaveLength(total);
    expect(copies.map((item) => item.description).sort()).toEqual(
      mockRequirements.map((item) => item.description).sort(),
    );
  });

  it('a stalled copy does not move', async () => {
    profileOf(MOCK_PROFILE_IDS.copying).copy_stalled = true;
    const read = await getRequirementProfile(await apiAs('examiner'), MOCK_PROFILE_IDS.copying);
    expect(read).toMatchObject({
      status: 'COPYING',
      copied_items: MOCK_COPY_STEP,
      copy_stalled: true,
    });
    expect(itemsOf(MOCK_PROFILE_IDS.copying)).toHaveLength(MOCK_COPY_STEP);
  });
});

describe('simulated /requirements by profile', () => {
  it('rn017 lists the items of the profile asked (absent or blank: the main one)', async () => {
    const api = await apiAs('examiner');
    const main = await listRequirements(api, { belt_id: MARROM.id });
    const blank = await api.get<{ id: string }[]>('/requirements', {
      belt_id: MARROM.id,
      profile_id: '',
    });
    const ready = await listRequirements(api, {
      belt_id: MARROM.id,
      profile_id: MOCK_PROFILE_IDS.ready,
    });
    expect(main.map((item) => item.profile_id)).toEqual(Array(7).fill('main'));
    expect(blank.map((item) => item.id)).toEqual(main.map((item) => item.id));
    expect(ready.map((item) => item.description)).toEqual(main.map((item) => item.description));
    expect(ready.every((item) => item.profile_id === MOCK_PROFILE_IDS.ready)).toBe(true);
    // A profile copying lists what was copied so far: Branca/Cinza, not Marrom yet.
    const copying = { profile_id: MOCK_PROFILE_IDS.copying };
    expect(await listRequirements(api, { ...copying, belt_id: MARROM.id })).toEqual([]);
    expect(await listRequirements(api, { ...copying, belt_id: BRANCA_CINZA.id })).toHaveLength(6);
  });

  it('a blank profile_id (spaces) is the main one, as find_profile reads it; any other is compared exactly', async () => {
    const api = await apiAs('examiner');
    const main = await listRequirements(api, { belt_id: MARROM.id });
    for (const blank of [' ', '   ', '	']) {
      const read = await api.get<{ id: string }[]>('/requirements', {
        belt_id: MARROM.id,
        profile_id: blank,
      });
      expect(read.map((item) => item.id)).toEqual(main.map((item) => item.id));
    }
    const padded = await failure(
      listRequirements(api, { belt_id: MARROM.id, profile_id: ` ${MOCK_PROFILE_IDS.ready}` }),
    );
    expect([padded.status, padded.message]).toEqual([404, 'Perfil de requisitos não encontrado']);
  });

  it('a profile that does not exist is a 404, after the 400 of the kind', async () => {
    const api = await apiAs('examiner');
    const missing = await failure(listRequirements(api, { profile_id: 'nenhum' }));
    expect([missing.status, missing.message]).toEqual([404, 'Perfil de requisitos não encontrado']);
    const badKind = await failure(api.get('/requirements', { profile_id: 'nenhum', kind: 'ORAL' }));
    expect(badKind.status).toBe(400);
  });

  it('rn017 the POST goes to the profile of the body; any examiner writes a ready profile', async () => {
    const api = await apiAs('examiner');
    const saved = await createRequirement(api, {
      ...NEW_ITEM,
      profile_id: MOCK_PROFILE_IDS.ready,
    });
    expect(saved).toMatchObject({ profile_id: MOCK_PROFILE_IDS.ready, sort_order: 1 });
    expect(itemsOf('main').some((item) => item.id === saved.id)).toBe(false);
    const edited = await updateRequirement(api, READY_ITEM, {
      ...NEW_ITEM,
      belt_id: MARROM.id,
      sort_order: 3,
    });
    expect(edited).toMatchObject({ id: READY_ITEM, profile_id: MOCK_PROFILE_IDS.ready });
    await deleteRequirement(api, READY_ITEM);
    expect(db.requirements.some((item) => item.id === READY_ITEM)).toBe(false);
  });

  it('rn017 only the admin master writes the main profile (403 for the other examiners)', async () => {
    const examiner = await apiAs('examiner');
    const message = 'Somente o administrador master altera o perfil principal de requisitos';
    for (const write of [
      createRequirement(examiner, NEW_ITEM),
      createRequirement(examiner, { ...NEW_ITEM, profile_id: 'main' }),
      updateRequirement(examiner, MAIN_ITEM, { ...NEW_ITEM, belt_id: MARROM.id }),
      deleteRequirement(examiner, MAIN_ITEM),
    ]) {
      const refused = await failure(write);
      expect([refused.status, refused.message]).toEqual([403, message]);
    }
    expect(itemsOf('main')).toHaveLength(mockRequirements.length);

    const master = await apiAs('master');
    expect(await createRequirement(master, NEW_ITEM)).toMatchObject({ profile_id: 'main' });
  });

  it('rn017 nobody writes a profile copying or being deleted (409), the master neither', async () => {
    const deleting = profileOf(MOCK_PROFILE_IDS.ready);
    deleting.status = 'DELETING';
    for (const api of [await apiAs('examiner'), await apiAs('master')]) {
      const copying = await failure(
        createRequirement(api, { ...NEW_ITEM, profile_id: MOCK_PROFILE_IDS.copying }),
      );
      expect([copying.status, copying.message]).toEqual([
        409,
        'O perfil ainda está sendo copiado. Aguarde o fim da cópia para alterar os itens.',
      ]);
      const edit = await failure(
        updateRequirement(api, COPYING_ITEM, { ...NEW_ITEM, belt_id: BRANCA_CINZA.id }),
      );
      expect(edit.status).toBe(409);
      const removal = await failure(deleteRequirement(api, READY_ITEM));
      expect([removal.status, removal.message]).toEqual([
        409,
        'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.',
      ]);
    }
  });

  it('the POST answers in the order of the API: 400 of the profile id, 404, 400 of the fields, 403', async () => {
    const examiner = await apiAs('examiner');
    const invalid = await failure(
      createRequirement(examiner, { ...NEW_ITEM, profile_id: 7 } as unknown as RequirementInput),
    );
    expect([invalid.status, invalid.message]).toEqual([400, 'Perfil: valor inválido']);
    const missing = await failure(
      createRequirement(examiner, { ...NEW_ITEM, category: '', profile_id: 'nenhum' }),
    );
    expect([missing.status, missing.message]).toEqual([404, 'Perfil de requisitos não encontrado']);
    const field = await failure(createRequirement(examiner, { ...NEW_ITEM, category: '' }));
    expect([field.status, field.message]).toEqual([400, 'Campo obrigatório: Categoria']);
  });

  it('an item whose profile no longer exists: the PUT and the DELETE answer 404 of the profile and write nothing', async () => {
    db.requirementProfiles = db.requirementProfiles.filter(
      (profile) => profile.id !== MOCK_PROFILE_IDS.ready,
    );
    const before = db.requirements.find((item) => item.id === READY_ITEM);
    expect(before).toBeDefined();
    const api = await apiAs('master');

    // Like `update_requirement`: the 404 of the item, then the 400 of the body, then the profile.
    const unknown = await failure(updateRequirement(api, 'nenhum', NEW_ITEM));
    expect([unknown.status, unknown.message]).toEqual([404, 'Requisito não encontrado']);
    const field = await failure(updateRequirement(api, READY_ITEM, { ...NEW_ITEM, category: '' }));
    expect([field.status, field.message]).toEqual([400, 'Campo obrigatório: Categoria']);
    const edit = await failure(updateRequirement(api, READY_ITEM, NEW_ITEM));
    expect([edit.status, edit.message]).toEqual([404, 'Perfil de requisitos não encontrado']);

    // Like `delete_requirement`: the 404 of the item, then the profile.
    const removal = await failure(deleteRequirement(api, READY_ITEM));
    expect([removal.status, removal.message]).toEqual([404, 'Perfil de requisitos não encontrado']);
    expect(db.requirements.find((item) => item.id === READY_ITEM)).toEqual(before);
  });

  it('the PUT never moves an item to another profile (400), resending its own is accepted', async () => {
    const api = await apiAs('master');
    const moved = await failure(
      updateRequirement(api, MAIN_ITEM, {
        ...NEW_ITEM,
        belt_id: MARROM.id,
        profile_id: MOCK_PROFILE_IDS.ready,
      }),
    );
    expect([moved.status, moved.message]).toEqual([
      400,
      'Perfil: o perfil de um requisito não pode ser alterado',
    ]);
    const kept = await updateRequirement(api, MAIN_ITEM, {
      ...NEW_ITEM,
      belt_id: MARROM.id,
      profile_id: 'main',
    });
    expect(kept.profile_id).toBe('main');
  });

  it('the exam sheet keeps only the items of the main profile (the profile of the events)', async () => {
    // Helena's exam (Marrom) is in progress at the open event.
    db = createMockDb({ requirementProfiles: true, includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    const api = await apiAs('examiner');
    const events = await api.get<{ id: string; status: string }[]>('/events');
    const open = events.find((event) => event.status === 'OPEN')!;
    const exams = await api.get<{ student_id: string; target_belt_id: string }[]>(
      `/events/${open.id}/exams`,
    );
    const marrom = exams.find((exam) => exam.target_belt_id === MARROM.id)!;
    const sheet = await api.get<{ items: { id: string; profile_id?: string }[] }>(
      `/events/${open.id}/exams/${marrom.student_id}`,
    );
    expect(sheet.items).toHaveLength(7);
    expect(sheet.items.every((item) => item.profile_id === 'main')).toBe(true);
    const refused = await failure(
      api.put(`/events/${open.id}/exams/${marrom.student_id}/answers/${READY_ITEM}`, {
        correct: true,
      }),
    );
    expect([refused.status, refused.message]).toEqual([
      400,
      'Item não pertence ao perfil de requisitos do exame',
    ]);
  });
});
