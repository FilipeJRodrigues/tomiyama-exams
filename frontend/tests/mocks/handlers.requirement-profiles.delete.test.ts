/**
 * Simulated "Excluir" (#144, step 4c-2) follows `delete_profile` of
 * `handlers/requirement_profiles.py` (`check_can_delete`, `plan_deletion` in
 * `domain/requirement_profiles.py`, `any_event_uses_profile`): the 202 with the profile in
 * `DELETING`, every refusal in the order of the API (RN017, § 3.2.1), the deletion repeated
 * (the same state, or the stalled one resumed), and the background deletion, which here advances
 * on each read of the profile until it leaves the list with its items.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient, type ApiClient } from '../../src/api/client';
import {
  createRequirementProfile,
  deleteRequirementProfile,
  getRequirementProfile,
  listRequirementProfiles,
  renameRequirementProfile,
  resumeRequirementProfileCopy,
} from '../../src/api/queries';
import type { RequirementProfile } from '../../src/api/types';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_MASTER_EMAIL } from '../../src/auth/mockConstants';
import {
  MOCK_DELETE_STEP,
  MOCK_EVENT_IDS,
  MOCK_PROFILE_IDS,
  createMockDb,
  mockRequirements,
  type MockDb,
} from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';

const NOT_FOUND = 'Perfil de requisitos não encontrado';
const MAIN_DELETE = 'O perfil principal não pode ser excluído';
const IN_USE = 'O perfil é usado por um evento e não pode ser excluído';
const COPY_IN_PROGRESS =
  'A cópia deste perfil está em andamento. Aguarde o fim da cópia para excluí-lo.';
const COPY_SOURCE =
  'O perfil está sendo copiado para outro perfil. Aguarde o fim da cópia, ou exclua o perfil em cópia, para excluí-lo.';
const DELETING = 'O perfil está sendo excluído';
const ITEMS_DELETING = 'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.';
const SOURCE_DELETING = 'O perfil de origem está sendo excluído. Escolha outro perfil.';
const LIMIT = 'Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro.';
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

function itemsOf(id: string): number {
  return db.requirements.filter((item) => item.profile_id === id).length;
}

async function names(api: ApiClient): Promise<string[]> {
  return (await listRequirementProfiles(api)).map((profile) => profile.name);
}

beforeEach(() => {
  use(createMockDb({ requirementProfiles: true }));
});

describe('simulated DELETE /requirement-profiles/{id}', () => {
  it('rn017 answers 202 with the profile DELETING, for any examiner; the list shows it so, with its items', async () => {
    const api = await apiAs('examiner');
    const before = { ...stored(SENSEI) };
    const deleted = await deleteRequirementProfile(api, SENSEI);
    expect(deleted).toEqual({
      ...before,
      status: 'DELETING',
      delete_updated_at: expect.any(String) as string,
      delete_stalled: false,
    });
    expect(stored(SENSEI).status).toBe('DELETING');
    expect(await listRequirementProfiles(api)).toContainEqual(deleted);
    // Its items stay until the background deletion goes (here, on each read of the profile).
    expect(itemsOf(SENSEI)).toBe(mockRequirements.length);
    expect(await names(api)).toEqual(['Principal', 'Perfil de verão', 'Perfil do Sensei']);
  });

  it('rn017 the deletion advances on each read of the profile; then the profile leaves the list with its items (404), and its name and place are free', async () => {
    const api = await apiAs('master');
    await deleteRequirementProfile(api, SENSEI);
    const total = mockRequirements.length;
    const reads = Math.ceil(total / MOCK_DELETE_STEP);
    for (let read = 1; read <= reads; read += 1) {
      expect(await getRequirementProfile(api, SENSEI)).toMatchObject({
        status: 'DELETING',
        delete_stalled: false,
      });
      expect(itemsOf(SENSEI)).toBe(Math.max(0, total - read * MOCK_DELETE_STEP));
    }
    // A few reads, as the screen rereads every 5 s.
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(reads).toBeLessThanOrEqual(4);
    expect(await failure(getRequirementProfile(api, SENSEI))).toEqual([404, NOT_FOUND]);
    expect(await names(api)).toEqual(['Principal', 'Perfil de verão']);
    expect(itemsOf(SENSEI)).toBe(0);
    expect(await failure(api.get('/requirements', { profile_id: SENSEI }))).toEqual([
      404,
      NOT_FOUND,
    ]);
    // Deleting it again: 404, as after a deletion that ended.
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([404, NOT_FOUND]);
    // The place and the name are free: the same name may be created again.
    expect(
      await createRequirementProfile(api, { name: 'Perfil do Sensei', source_profile_id: 'main' }),
    ).toMatchObject({ name: 'Perfil do Sensei', status: 'COPYING' });
    // The main profile keeps its items.
    expect(itemsOf('main')).toBe(total);
  });

  it('rn017 a profile being deleted still counts in the limit and keeps its name; its items, its name and its copy are not changed, and it is no source', async () => {
    const api = await apiAs('master');
    await deleteRequirementProfile(api, SENSEI);
    expect(
      await failure(createRequirementProfile(api, { name: 'Outro', source_profile_id: 'main' })),
    ).toEqual([409, LIMIT]);
    expect(await failure(renameRequirementProfile(api, SENSEI, { name: 'Outro' }))).toEqual([
      409,
      DELETING,
    ]);
    expect(await failure(resumeRequirementProfileCopy(api, SENSEI))).toEqual([409, DELETING]);
    const item = db.requirements.find((candidate) => candidate.profile_id === SENSEI);
    expect(await failure(api.delete(`/requirements/${item?.id ?? ''}`))).toEqual([
      409,
      ITEMS_DELETING,
    ]);
    // With room, it is still no source.
    db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SUMMER);
    expect(
      await failure(createRequirementProfile(api, { name: 'Outro', source_profile_id: SENSEI })),
    ).toEqual([409, SOURCE_DELETING]);
  });

  it('rn017 never deletes the main profile (403, the master too), before reading it', async () => {
    for (const who of ['master', 'examiner'] as const) {
      const api = await apiAs(who);
      expect(await failure(deleteRequirementProfile(api, 'main'))).toEqual([403, MAIN_DELETE]);
    }
    // The id is compared exactly: another case is a profile that does not exist.
    const api = await apiAs('master');
    expect(await failure(deleteRequirementProfile(api, 'MAIN'))).toEqual([404, NOT_FOUND]);
  });

  it('answers 404 for an unknown id and for one longer than 1024 bytes', async () => {
    const api = await apiAs('examiner');
    expect(await failure(deleteRequirementProfile(api, 'nenhum'))).toEqual([404, NOT_FOUND]);
    expect(await failure(deleteRequirementProfile(api, 'é'.repeat(513)))).toEqual([404, NOT_FOUND]);
  });

  it('rn017 a copy going on is not deleted (409); a stalled copy is, and is no longer a copy', async () => {
    const api = await apiAs('examiner');
    expect(await failure(deleteRequirementProfile(api, SUMMER))).toEqual([409, COPY_IN_PROGRESS]);
    expect(stored(SUMMER).status).toBe('COPYING');
    stored(SUMMER).copy_stalled = true;
    expect(await deleteRequirementProfile(api, SUMMER)).toMatchObject({
      id: SUMMER,
      status: 'DELETING',
      copy_stalled: false,
      delete_stalled: false,
    });
    // The copy does not go on: the deletion does.
    const copied = itemsOf(SUMMER);
    await getRequirementProfile(api, SUMMER);
    expect(itemsOf(SUMMER)).toBe(Math.max(0, copied - MOCK_DELETE_STEP));
  });

  it('rn017 a profile another profile is being copied from is not deleted (409), the copy going on or stalled', async () => {
    const api = await apiAs('examiner');
    stored(SUMMER).source_profile_id = SENSEI;
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([409, COPY_SOURCE]);
    stored(SUMMER).copy_stalled = true;
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([409, COPY_SOURCE]);
    expect(stored(SENSEI).status).toBe('READY');
    // The copy ended: it may be deleted.
    stored(SUMMER).status = 'READY';
    expect(await deleteRequirementProfile(api, SENSEI)).toMatchObject({ status: 'DELETING' });
  });

  it('rn017 a profile an event uses, open or closed, is not deleted (409) and keeps its status; an event without a profile is the main one', async () => {
    const api = await apiAs('master');
    const [open, closed] = db.events;
    if (!open || !closed) throw new Error('sem os eventos');
    closed.profile_id = SENSEI;
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([409, IN_USE]);
    expect(stored(SENSEI).status).toBe('READY');
    closed.profile_id = 'main';
    open.profile_id = SENSEI;
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([409, IN_USE]);
    // A stalled copy too: it stays as it was.
    stored(SUMMER).copy_stalled = true;
    closed.profile_id = SUMMER;
    expect(await failure(deleteRequirementProfile(api, SUMMER))).toEqual([409, IN_USE]);
    expect(stored(SUMMER)).toMatchObject({ status: 'COPYING', copy_stalled: true });
    // Events without a profile (saved before the profiles) never block.
    delete open.profile_id;
    delete closed.profile_id;
    expect(await deleteRequirementProfile(api, SENSEI)).toMatchObject({ status: 'DELETING' });
  });

  it('answers in the order of the API: the copy before the source, the source before the event', async () => {
    const api = await apiAs('examiner');
    const [, closed] = db.events;
    if (!closed) throw new Error('sem o evento');
    closed.profile_id = SUMMER;
    // "Perfil de verão" copies from "Perfil do Sensei"; an event uses "Perfil de verão".
    stored(SUMMER).source_profile_id = SENSEI;
    expect(await failure(deleteRequirementProfile(api, SUMMER))).toEqual([409, COPY_IN_PROGRESS]);
    closed.profile_id = SENSEI;
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([409, COPY_SOURCE]);
  });

  it('rn017 again on a profile being deleted: 202 as it is; once stalled, resumed with a new sign of life', async () => {
    const api = await apiAs('examiner');
    const first = await deleteRequirementProfile(api, SENSEI);
    expect(await deleteRequirementProfile(api, SENSEI)).toEqual(first);
    // Stalled (no sign of life for 15 minutes): the DELETE resumes it.
    Object.assign(stored(SENSEI), {
      delete_updated_at: '2026-11-20T12:00:00+00:00',
      delete_stalled: true,
    });
    const items = itemsOf(SENSEI);
    // A stalled deletion does not move.
    await getRequirementProfile(api, SENSEI);
    expect(itemsOf(SENSEI)).toBe(items);
    const resumed = await deleteRequirementProfile(api, SENSEI);
    expect(resumed).toMatchObject({ status: 'DELETING', delete_stalled: false });
    expect(resumed.delete_updated_at).not.toBe('2026-11-20T12:00:00+00:00');
    await getRequirementProfile(api, SENSEI);
    expect(itemsOf(SENSEI)).toBe(items - MOCK_DELETE_STEP);
  });

  it('rn017 an item with answers is never deleted: the deletion stops there, and the profile stays DELETING', async () => {
    const api = await apiAs('examiner');
    const item = db.requirements.find((candidate) => candidate.profile_id === SENSEI);
    if (!item) throw new Error('sem item');
    db.answers.push({
      exam_id: 'exame-qualquer',
      requirement_id: item.id,
      correct: true,
      marked_by: 'mock-examiner',
      marked_at: '2026-11-21T13:30:00+00:00',
    });
    await deleteRequirementProfile(api, SENSEI);
    for (let read = 0; read < 10; read += 1) await getRequirementProfile(api, SENSEI);
    expect(db.requirements.filter((candidate) => candidate.profile_id === SENSEI)).toEqual([item]);
    expect(stored(SENSEI).status).toBe('DELETING');
  });

  it('is for examiners only (403 for a guardian, 401 without a token)', async () => {
    expect(await failure(deleteRequirementProfile(await apiAs('guardian'), SENSEI))).toEqual([
      403,
      'Esta área é dos examinadores',
    ]);
    const [status] = await failure(deleteRequirementProfile(await apiAs(null), SENSEI));
    expect(status).toBe(401);
    expect(stored(SENSEI).status).toBe('READY');
  });
});

describe('the deletion options of the simulation', () => {
  it('stalledDeletion: the first deletion starts stalled (no sign of life) and does not move; resumed, it goes on; the next one starts as usual', async () => {
    use(createMockDb({ requirementProfiles: true, stalledDeletion: true }));
    const api = await apiAs('examiner');
    expect(await deleteRequirementProfile(api, SENSEI)).toMatchObject({
      status: 'DELETING',
      delete_updated_at: null,
      delete_stalled: true,
    });
    const items = itemsOf(SENSEI);
    await getRequirementProfile(api, SENSEI);
    expect(itemsOf(SENSEI)).toBe(items);
    expect(await deleteRequirementProfile(api, SENSEI)).toMatchObject({ delete_stalled: false });
    await getRequirementProfile(api, SENSEI);
    expect(itemsOf(SENSEI)).toBe(items - MOCK_DELETE_STEP);

    stored(SUMMER).copy_stalled = true;
    expect(await deleteRequirementProfile(api, SUMMER)).toMatchObject({ delete_stalled: false });
  });

  it('profileInUse: a closed event without exams uses "Perfil do Sensei" (409); without it, the event is gone and the profile may be deleted', async () => {
    use(createMockDb({ requirementProfiles: true, profileInUse: true }));
    const api = await apiAs('examiner');
    const event = db.events.find((item) => item.id === MOCK_EVENT_IDS.profileInUse);
    expect(event).toMatchObject({ status: 'CLOSED', profile_id: SENSEI });
    expect(db.exams.some((exam) => exam.event_id === MOCK_EVENT_IDS.profileInUse)).toBe(false);
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([409, IN_USE]);
    await api.delete(`/events/${MOCK_EVENT_IDS.profileInUse}`);
    expect(await deleteRequirementProfile(api, SENSEI)).toMatchObject({ status: 'DELETING' });
    // Not in a simulation without profiles.
    use(createMockDb({ profileInUse: true }));
    expect(db.events.map((item) => item.id)).not.toContain(MOCK_EVENT_IDS.profileInUse);
  });
});
