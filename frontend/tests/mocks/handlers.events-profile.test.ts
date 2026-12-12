/**
 * The simulated events follow `backend/README.md` on the requirement profile of the event (#144,
 * RN016, § 3.2.1, § 6.5): `profile_id` in `POST /events` and `PUT /events/{id}`, with the API's
 * refusals in the API's order ("Perfil de requisitos do evento"); the read-only `has_exams` in
 * every answer with an event, from the same count as the lock of the profile, kept by the
 * attendances and their removals ("Evento com exames (`has_exams`…)", step 4d-1); and the exam
 * sheet and its marking by the event's profile ("A ficha usa o perfil do evento").
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient, type ApiClient } from '../../src/api/client';
import {
  closeEventRemoving,
  confirmAttendance,
  createEvent,
  deleteRequirementProfile,
  getExamSheet,
  listEvents,
  markAnswer,
  removeAttendance,
  unmarkAnswer,
  updateEvent,
} from '../../src/api/queries';
import type { ExamEvent } from '../../src/api/types';
import { createMockAuth } from '../../src/auth/mockAuth';
import type { Role } from '../../src/auth/types';
import {
  MOCK_EVENT_IDS,
  MOCK_PROFILE_IDS,
  createMockDb,
  mockCopiedRequirementId,
  mockRequirementId,
  type MockDb,
  type MockEvent,
} from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';

const { open: OPEN, closed: CLOSED } = MOCK_EVENT_IDS;
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;
const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';

const NOT_FOUND = 'Perfil de requisitos não encontrado';
const INVALID = 'Perfil: valor inválido';
const TOO_LONG = 'Perfil: máximo de 64 caracteres';
const COPYING =
  'O perfil ainda está sendo copiado. Aguarde o fim da cópia para usá-lo em um evento.';
const DELETING = 'O perfil está sendo excluído e não pode ser usado em um evento.';
const LOCKED =
  'O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames';
const NOT_IN_PROFILE = 'Item não pertence ao perfil de requisitos do exame';

let db: MockDb;

function use(next: MockDb) {
  db = next;
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
}

async function apiAs(role: Role): Promise<ApiClient> {
  const auth = createMockAuth(null);
  await auth.signIn({ email: 'pessoa@example.com', password: 'senha-teste', role });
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

/** Bodies the typed helpers would not build (wrong types, `has_exams`). */
function rawPost(api: ApiClient, body: unknown) {
  return api.post<ExamEvent>('/events', body);
}

function rawPut(api: ApiClient, id: string, body: unknown) {
  return api.put<ExamEvent>(`/events/${id}`, body);
}

function getEvent(api: ApiClient, id: string) {
  return api.get<ExamEvent>(`/events/${id}`);
}

function stored(id: string): MockEvent {
  const event = db.events.find((item) => item.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

/** A copy of the stored event, to compare after a refusal. */
function snapshot(id: string): MockEvent {
  return { ...stored(id) };
}

async function listed(api: ApiClient, id: string): Promise<ExamEvent | undefined> {
  return (await listEvents(api)).find((event) => event.id === id);
}

/** "Perfil do Sensei" goes to `DELETING` through the API (no event uses it). */
async function startDeletingSensei(api: ApiClient) {
  expect(await deleteRequirementProfile(api, SENSEI)).toMatchObject({ status: 'DELETING' });
}

beforeEach(() => {
  use(createMockDb({ requirementProfiles: true }));
});

describe('simulated POST /events with the profile (#144)', () => {
  it('rn016 without a profile (absent, null or blank) the event is the main one, stored so, and has no exams', async () => {
    const api = await apiAs('examiner');
    for (const profile of [undefined, null, '', '   ']) {
      const created = await rawPost(api, {
        name: 'Exame junho/2027',
        exam_date: '2027-06-12',
        profile_id: profile,
      });
      expect(created).toMatchObject({ profile_id: 'main', has_exams: false });
      const { has_exams: hasExams, ...fields } = created;
      expect(hasExams).toBe(false);
      // The API stores the profile, never `has_exams`.
      expect(stored(created.id)).toEqual(fields);
    }
  });

  it('rn016 a ready profile is stored and sent back, trimmed; createEvent sends it', async () => {
    const api = await apiAs('examiner');
    const created = await createEvent(api, {
      name: 'Exame do Sensei',
      exam_date: '2027-06-12',
      profile_id: SENSEI,
    });
    expect(created).toMatchObject({ profile_id: SENSEI, has_exams: false, status: 'OPEN' });
    expect(stored(created.id).profile_id).toBe(SENSEI);
    const trimmed = await rawPost(api, {
      name: 'Exame aparado',
      exam_date: '2027-06-13',
      profile_id: `  ${SENSEI} `,
    });
    expect(trimmed.profile_id).toBe(SENSEI);
  });

  it('rn016 refuses in the order of the API: name, date, status, the profile field, then 404 and 409 of the profile; nothing is stored', async () => {
    const api = await apiAs('examiner');
    const valid = { name: 'Exame', exam_date: '2027-03-20' };
    const cases: [unknown, number, string][] = [
      [{ profile_id: 5 }, 400, 'Campo obrigatório: Nome'],
      [{ name: 'Exame', profile_id: 5 }, 400, 'Campo obrigatório: Data do exame'],
      [{ ...valid, status: 'x', profile_id: 5 }, 400, 'Situação: valor inválido'],
      [{ ...valid, profile_id: 5 }, 400, INVALID],
      [{ ...valid, profile_id: [SENSEI] }, 400, INVALID],
      [{ ...valid, profile_id: true }, 400, INVALID],
      [{ ...valid, profile_id: { id: SENSEI } }, 400, INVALID],
      // The field before the profile: too long and unknown is the 400.
      [{ ...valid, profile_id: 'x'.repeat(65) }, 400, TOO_LONG],
      // 64 code points once trimmed is a valid field: then the profile is looked for.
      [{ ...valid, profile_id: ` ${'x'.repeat(64)} ` }, 404, NOT_FOUND],
      [{ ...valid, profile_id: 'nao-existe' }, 404, NOT_FOUND],
      // The id is compared exactly (only trimmed), as in `/requirements`.
      [{ ...valid, profile_id: 'MAIN' }, 404, NOT_FOUND],
      [{ ...valid, profile_id: SENSEI.toUpperCase() }, 404, NOT_FOUND],
      [{ ...valid, profile_id: SUMMER }, 409, COPYING],
    ];
    const before = db.events.length;
    for (const [body, status, message] of cases) {
      expect(await failure(rawPost(api, body))).toEqual([status, message]);
    }
    // A copy stalled is still a copy.
    const summer = db.requirementProfiles.find((profile) => profile.id === SUMMER);
    if (!summer) throw new Error('sem o perfil de verão');
    summer.copy_stalled = true;
    expect(await failure(rawPost(api, { ...valid, profile_id: SUMMER }))).toEqual([409, COPYING]);
    await startDeletingSensei(api);
    expect(await failure(rawPost(api, { ...valid, profile_id: SENSEI }))).toEqual([409, DELETING]);
    expect(db.events).toHaveLength(before);
  });

  it('rn016 ignores has_exams in the body: a new event has none', async () => {
    const api = await apiAs('examiner');
    const created = await rawPost(api, {
      name: 'Exame',
      exam_date: '2027-03-20',
      has_exams: true,
    });
    expect(created.has_exams).toBe(false);
    expect(stored(created.id)).not.toHaveProperty('has_exams');
  });
});

describe('simulated PUT /events/{id} with the profile (#144)', () => {
  it('rn016 without a profile (absent, null or blank) the stored one stays and is not written', async () => {
    const api = await apiAs('examiner');
    // The open event was stored before the profiles: the answers say main, nothing is written.
    expect(stored(OPEN)).not.toHaveProperty('profile_id');
    for (const profile of [undefined, null, '', '  ']) {
      const saved = await rawPut(api, OPEN, { name: 'Exame novembro', profile_id: profile });
      expect(saved).toMatchObject({ name: 'Exame novembro', profile_id: 'main', has_exams: false });
    }
    expect(stored(OPEN)).not.toHaveProperty('profile_id');
  });

  it('rn016 the same profile is accepted even with exams, unchecked, and the rest of the edit is written', async () => {
    const api = await apiAs('examiner');
    // The closed event has an exam (Élida's).
    const same = await updateEvent(api, CLOSED, { name: 'Exame de março', profile_id: 'main' });
    expect(same).toMatchObject({ name: 'Exame de março', profile_id: 'main', has_exams: true });
    expect(await rawPut(api, CLOSED, { profile_id: ' main ' })).toMatchObject({
      profile_id: 'main',
    });
    expect(stored(CLOSED)).not.toHaveProperty('profile_id');
    expect(stored(CLOSED).name).toBe('Exame de março');
    // Not looked for again: a profile that no longer exists (data put by hand) is kept.
    stored(CLOSED).profile_id = 'perfil-apagado';
    expect(
      await rawPut(api, CLOSED, { name: 'Ainda', profile_id: 'perfil-apagado' }),
    ).toMatchObject({ name: 'Ainda', profile_id: 'perfil-apagado', has_exams: true });
  });

  it('rn016 another ready profile is written while the event has no exams, open or closed, and back to the main one', async () => {
    const api = await apiAs('examiner');
    const changed = await updateEvent(api, OPEN, { profile_id: SENSEI });
    expect(changed).toMatchObject({
      id: OPEN,
      profile_id: SENSEI,
      status: 'OPEN',
      has_exams: false,
    });
    expect(stored(OPEN).profile_id).toBe(SENSEI);
    expect((await getEvent(api, OPEN)).profile_id).toBe(SENSEI);
    expect((await listed(api, OPEN))?.profile_id).toBe(SENSEI);

    const back = await updateEvent(api, OPEN, { profile_id: 'main' });
    expect(back.profile_id).toBe('main');
    expect(stored(OPEN).profile_id).toBe('main');

    // Changing the profile and closing in the same request: without exams, none in progress.
    const closed = await updateEvent(api, OPEN, { status: 'CLOSED', profile_id: SENSEI });
    expect(closed).toMatchObject({ status: 'CLOSED', profile_id: SENSEI, has_exams: false });
    // And reopening with another change.
    const reopened = await updateEvent(api, OPEN, { status: 'OPEN', profile_id: 'main' });
    expect(reopened).toMatchObject({ status: 'OPEN', profile_id: 'main' });
  });

  it('rn016 another profile in an event with exams is the 409, and nothing of the request is written', async () => {
    const api = await apiAs('examiner');
    const before = snapshot(CLOSED);
    expect(
      await failure(
        updateEvent(api, CLOSED, { name: 'Outro nome', status: 'OPEN', profile_id: SENSEI }),
      ),
    ).toEqual([409, LOCKED]);
    expect(stored(CLOSED)).toEqual(before);
  });

  it('rn016 refuses in the order of the API: event, name, status, date, the profile field, 404 and 409 of the profile, the lock, the closing', async () => {
    const api = await apiAs('examiner');
    const cases: [string, unknown, number, string][] = [
      ['nao-existe', { profile_id: 5 }, 404, 'Evento não encontrado'],
      [CLOSED, { name: '', profile_id: 5 }, 400, 'Campo obrigatório: Nome'],
      [CLOSED, { status: 'x', profile_id: 5 }, 400, 'Situação: valor inválido'],
      [
        CLOSED,
        { exam_date: '2000-01-01', profile_id: 5 },
        400,
        'A data do evento não pode ser alterada',
      ],
      [CLOSED, { profile_id: 5 }, 400, INVALID],
      [CLOSED, { profile_id: [SENSEI] }, 400, INVALID],
      [CLOSED, { profile_id: 'x'.repeat(65) }, 400, TOO_LONG],
      // The closed event has exams: the profile is looked for before the lock.
      [CLOSED, { profile_id: 'nao-existe' }, 404, NOT_FOUND],
      [CLOSED, { profile_id: 'MAIN' }, 404, NOT_FOUND],
      [CLOSED, { profile_id: SUMMER }, 409, COPYING],
      [CLOSED, { profile_id: SENSEI }, 409, LOCKED],
    ];
    for (const [id, body, status, message] of cases) {
      expect(await failure(rawPut(api, id, body))).toEqual([status, message]);
    }
    await startDeletingSensei(api);
    expect(await failure(rawPut(api, CLOSED, { profile_id: SENSEI }))).toEqual([409, DELETING]);
  });

  it('rn016 rn008a a change of profile that also closes an event with an exam in progress gets the lock, not the closing refusal', async () => {
    const api = await apiAs('examiner');
    await updateEvent(api, OPEN, { profile_id: SENSEI });
    await confirmAttendance(api, OPEN, ANA);
    const before = snapshot(OPEN);
    expect(await failure(rawPut(api, OPEN, { status: 'CLOSED', profile_id: 'main' }))).toEqual([
      409,
      LOCKED,
    ]);
    // The same profile is no change: the closing is checked (#198).
    expect(await failure(rawPut(api, OPEN, { status: 'CLOSED', profile_id: SENSEI }))).toEqual([
      409,
      'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.',
    ]);
    expect(stored(OPEN)).toEqual(before);
  });

  it('rn016 ignores has_exams in the body: the answer and the event keep their own', async () => {
    const api = await apiAs('examiner');
    const saved = await rawPut(api, OPEN, { name: 'Exame', has_exams: true });
    expect(saved.has_exams).toBe(false);
    expect(stored(OPEN)).not.toHaveProperty('has_exams');
    expect((await rawPut(api, CLOSED, { has_exams: false })).has_exams).toBe(true);
  });
});

describe('simulated has_exams in every answer with an event (#144, step 4d-1)', () => {
  it('rn016 the list and the event say whether it has exams; an event stored without a profile is the main one', async () => {
    const api = await apiAs('examiner');
    const list = await listEvents(api);
    expect(list.map((event) => [event.id, event.profile_id, event.has_exams])).toEqual([
      [OPEN, 'main', false],
      [CLOSED, 'main', true],
    ]);
    expect(await getEvent(api, OPEN)).toEqual({
      ...stored(OPEN),
      profile_id: 'main',
      has_exams: false,
    });
    expect(await getEvent(api, CLOSED)).toEqual({
      ...stored(CLOSED),
      profile_id: 'main',
      has_exams: true,
    });
  });

  it('rn016 a has_exams put in the stored event by hand is ignored', async () => {
    const api = await apiAs('examiner');
    Object.assign(stored(OPEN), { has_exams: true });
    Object.assign(stored(CLOSED), { has_exams: false });
    expect((await getEvent(api, OPEN)).has_exams).toBe(false);
    expect((await listed(api, CLOSED))?.has_exams).toBe(true);
  });

  it('rn016 the PUT answers the event as written: with exams after a rename, none after a change of profile', async () => {
    const api = await apiAs('examiner');
    expect((await updateEvent(api, CLOSED, { name: 'Renomeado' })).has_exams).toBe(true);
    expect((await updateEvent(api, CLOSED, { status: 'OPEN' })).has_exams).toBe(true);
    expect((await updateEvent(api, OPEN, { profile_id: SENSEI })).has_exams).toBe(false);
    expect((await updateEvent(api, OPEN, { status: 'CLOSED' })).has_exams).toBe(false);
  });

  it('rn016 rn005 the exam sheet brings the event with its profile and has_exams', async () => {
    use(createMockDb({ includeShowcase: true }));
    const api = await apiAs('examiner');
    const sheet = await getExamSheet(api, OPEN, HELENA);
    expect(sheet.event).toEqual({ ...stored(OPEN), profile_id: 'main', has_exams: true });
  });

  it('rn016 rn020 closing with the removals answers has_exams after them: none left, or the decided ones', async () => {
    use(createMockDb({ includeShowcase: true, closingDemo: true, requirementProfiles: true }));
    const api = await apiAs('examiner');
    const carla = db.exams.find((exam) => exam.student_id === CARLA && exam.event_id === OPEN);
    const helena = db.exams.find((exam) => exam.student_id === HELENA && exam.event_id === OPEN);
    if (!carla || !helena) throw new Error('sem os exames do evento aberto');
    // Carla's exam is decided: it stays, and the event still has exams.
    Object.assign(carla, { status: 'FAILED', decided_by_id: 'mock-examiner-2' });
    const kept = await closeEventRemoving(api, OPEN, {
      remove_attendance_of: [{ student_id: HELENA, exam_id: helena.id }],
    });
    expect(kept.event).toMatchObject({ status: 'CLOSED', profile_id: 'main', has_exams: true });

    // Only the removed ones: none left, and the profile may change again.
    use(createMockDb({ includeShowcase: true, requirementProfiles: true }));
    const only = db.exams.find((exam) => exam.student_id === HELENA && exam.event_id === OPEN);
    if (!only) throw new Error('sem o exame da Helena');
    const closed = await closeEventRemoving(api, OPEN, {
      remove_attendance_of: [{ student_id: HELENA, exam_id: only.id }],
    });
    expect(closed).toEqual({
      event: { ...stored(OPEN), profile_id: 'main', has_exams: false },
      removed_count: 1,
    });
    expect(stored(OPEN)).not.toHaveProperty('has_exams');
    expect((await updateEvent(api, OPEN, { profile_id: SENSEI })).profile_id).toBe(SENSEI);
  });
});

describe('simulated lock of the profile follows the attendances (#144, RN005, RN020)', () => {
  it('rn016 an attendance locks the profile and makes has_exams true; its removal frees it again', async () => {
    const api = await apiAs('examiner');
    // Read before the attendance: an old has_exams does not stop the 409.
    expect((await listed(api, OPEN))?.has_exams).toBe(false);
    await confirmAttendance(api, OPEN, ANA);
    expect(await failure(updateEvent(api, OPEN, { profile_id: SENSEI }))).toEqual([409, LOCKED]);
    expect((await listed(api, OPEN))?.has_exams).toBe(true);
    expect((await getEvent(api, OPEN)).has_exams).toBe(true);
    expect((await updateEvent(api, OPEN, { name: 'Com exame' })).has_exams).toBe(true);
    expect(stored(OPEN)).not.toHaveProperty('profile_id');

    await removeAttendance(api, OPEN, ANA);
    expect((await listed(api, OPEN))?.has_exams).toBe(false);
    expect(await updateEvent(api, OPEN, { profile_id: SENSEI })).toMatchObject({
      profile_id: SENSEI,
      has_exams: false,
    });
  });

  it('rn016 rn008 a decided exam keeps the event with exams', async () => {
    use(createMockDb({ includeShowcase: true, requirementProfiles: true }));
    const api = await apiAs('examiner');
    const helena = db.exams.find((exam) => exam.student_id === HELENA && exam.event_id === OPEN);
    if (!helena) throw new Error('sem o exame da Helena');
    Object.assign(helena, { status: 'APPROVED', decided_by_id: 'mock-examiner-2' });
    expect((await getEvent(api, OPEN)).has_exams).toBe(true);
    expect(await failure(updateEvent(api, OPEN, { profile_id: SENSEI }))).toEqual([409, LOCKED]);
  });

  it('rn017 the deletion of a profile still sees the events that use it, and a profile being deleted is never chosen', async () => {
    const api = await apiAs('examiner');
    const inUse = 'O perfil é usado por um evento e não pode ser excluído';
    await updateEvent(api, OPEN, { profile_id: SENSEI });
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([409, inUse]);
    await updateEvent(api, OPEN, { profile_id: 'main' });
    const created = await createEvent(api, {
      name: 'Exame do Sensei',
      exam_date: '2027-06-12',
      profile_id: SENSEI,
    });
    expect(await failure(deleteRequirementProfile(api, SENSEI))).toEqual([409, inUse]);
    await api.delete(`/events/${created.id}`);
    await startDeletingSensei(api);
    expect(await failure(updateEvent(api, OPEN, { profile_id: SENSEI }))).toEqual([409, DELETING]);
    expect(db.events.some((event) => event.profile_id === SENSEI)).toBe(false);
  });
});

describe('simulated exam sheet by the profile of the event (#144)', () => {
  const CINZA_AZUL_MAIN = [1, 2].map((order) => mockRequirementId('Cinza/Azul', order));
  const CINZA_AZUL_SENSEI = CINZA_AZUL_MAIN.map((id) => mockCopiedRequirementId(SENSEI, id));

  it('rn006 rn007 the sheet has the target belt items of the event profile only, and marks only them', async () => {
    const api = await apiAs('examiner');
    await updateEvent(api, OPEN, { profile_id: SENSEI });
    // Ana is eligible to Cinza/Azul (the mock's fixed eligibility).
    await confirmAttendance(api, OPEN, ANA);
    const sheet = await getExamSheet(api, OPEN, ANA);
    expect(sheet.event).toMatchObject({ profile_id: SENSEI, has_exams: true });
    expect(sheet.items.map((item) => [item.id, item.profile_id])).toEqual(
      CINZA_AZUL_SENSEI.map((id) => [id, SENSEI]),
    );
    expect(sheet.summary).toEqual({
      THEORY: { kind: 'THEORY', total: 1, marked: 0, correct: 0, percent: 0 },
      PRACTICE: { kind: 'PRACTICE', total: 1, marked: 0, correct: 0, percent: 0 },
    });

    const marked = await markAnswer(api, OPEN, ANA, CINZA_AZUL_SENSEI[0]!, true);
    expect(marked.summary.PRACTICE).toEqual({
      kind: 'PRACTICE',
      total: 1,
      marked: 1,
      correct: 1,
      percent: 100,
    });
    // The main profile's item of the same belt is not on this sheet.
    expect(await failure(markAnswer(api, OPEN, ANA, CINZA_AZUL_MAIN[1]!, true))).toEqual([
      400,
      NOT_IN_PROFILE,
    ]);
    expect(await failure(unmarkAnswer(api, OPEN, ANA, CINZA_AZUL_MAIN[0]!))).toEqual([
      400,
      NOT_IN_PROFILE,
    ]);
    // Another belt comes first, whatever the profile of the item.
    const otherBelt = mockCopiedRequirementId(SENSEI, mockRequirementId('Marrom', 1));
    expect(await failure(markAnswer(api, OPEN, ANA, otherBelt, true))).toEqual([
      400,
      'Item não pertence à faixa do exame',
    ]);
    expect(await failure(markAnswer(api, OPEN, ANA, mockRequirementId('Marrom', 1), true))).toEqual(
      [400, 'Item não pertence à faixa do exame'],
    );
    expect((await unmarkAnswer(api, OPEN, ANA, CINZA_AZUL_SENSEI[0]!)).answer).toBeNull();
  });

  it('rn006 an event of the main profile refuses the items of another profile', async () => {
    const api = await apiAs('examiner');
    await confirmAttendance(api, OPEN, ANA);
    const sheet = await getExamSheet(api, OPEN, ANA);
    expect(sheet.items.map((item) => item.id)).toEqual(CINZA_AZUL_MAIN);
    expect(await failure(markAnswer(api, OPEN, ANA, CINZA_AZUL_SENSEI[0]!, false))).toEqual([
      400,
      NOT_IN_PROFILE,
    ]);
    expect((await markAnswer(api, OPEN, ANA, CINZA_AZUL_MAIN[0]!, false)).answer?.correct).toBe(
      false,
    );
  });

  it('rn006 items of the main profile stored without a profile stay on the sheets of the main one', async () => {
    const api = await apiAs('examiner');
    for (const item of db.requirements) {
      if (item.profile_id === 'main') delete item.profile_id;
    }
    await confirmAttendance(api, OPEN, ANA);
    expect((await getExamSheet(api, OPEN, ANA)).items.map((item) => item.id)).toEqual(
      CINZA_AZUL_MAIN,
    );
    expect((await markAnswer(api, OPEN, ANA, CINZA_AZUL_MAIN[1]!, true)).answer?.correct).toBe(
      true,
    );
  });
});

describe('the openProfileEvent option of the simulation (#144, step 4d)', () => {
  it('an open event without exams uses "Perfil do Sensei"; an attendance in it gives the sheet of that profile and locks it', async () => {
    use(createMockDb({ requirementProfiles: true, openProfileEvent: true }));
    const api = await apiAs('examiner');
    const id = MOCK_EVENT_IDS.openProfile;
    // A week before the open event, which is still the most recent one.
    expect(
      (await listEvents(api)).map((event) => [event.id, event.profile_id, event.has_exams]),
    ).toEqual([
      [OPEN, 'main', false],
      [id, SENSEI, false],
      [CLOSED, 'main', true],
    ]);
    expect(await getEvent(api, id)).toMatchObject({
      name: 'Exame infantil/2026',
      exam_date: '2026-11-14',
      status: 'OPEN',
    });
    await confirmAttendance(api, id, ANA);
    const sheet = await getExamSheet(api, id, ANA);
    expect(sheet.items.every((item) => item.profile_id === SENSEI)).toBe(true);
    expect(sheet.items).toHaveLength(2);
    expect(await failure(updateEvent(api, id, { profile_id: 'main' }))).toEqual([409, LOCKED]);
  });

  it('is off by default and needs the simulated profiles', () => {
    const ids = (next: MockDb) => next.events.map((event) => event.id);
    expect(ids(createMockDb())).not.toContain(MOCK_EVENT_IDS.openProfile);
    expect(ids(createMockDb({ requirementProfiles: true }))).not.toContain(
      MOCK_EVENT_IDS.openProfile,
    );
    expect(ids(createMockDb({ openProfileEvent: true }))).not.toContain(MOCK_EVENT_IDS.openProfile);
  });
});
