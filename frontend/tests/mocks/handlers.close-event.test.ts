/**
 * The simulated API closes an event removing the attendances still in progress like the backend
 * (RN016, RN020, #211, `backend/README.md`, "Encerrar removendo as presenças pendentes"):
 * `GET /events/{id}/exams?include=marked_count` brings the marks of each exam in progress (400
 * for another `include`), and `POST /events/{id}/close` answers 200 with the closed event and the
 * number removed, only when the list is exactly the exams in progress; the refusals come in the
 * order of the README table, and nothing changes on a refusal. The browser data (`closingDemo`)
 * has two exams in progress in the open event, one with marks.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient, type ApiClient } from '../../src/api/client';
import {
  closeEventRemoving,
  getExamSheet,
  listEventExams,
  listEventExamsWithMarks,
  listStudents,
} from '../../src/api/queries';
import type { AttendanceToRemove } from '../../src/api/types';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { ANA, CARLA, HELENA, examIdOf, holdInProgress } from '../features/events/closingHelpers';
import { server, TEST_API_URL } from '../msw-server';

const OPEN = MOCK_EVENT_IDS.open;
const CLOSED = MOCK_EVENT_IDS.closed;
const MISSING = '00000000-0000-4000-8000-000000000000';
const TOO_MANY =
  'Não é possível remover mais de 33 presenças ao encerrar o evento. Decida ou remova a presença de alguns alunos primeiro.';
const LIST_CHANGED =
  'A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar.';

let db: MockDb;

async function apiAs(role: 'examiner' | 'guardian'): Promise<ApiClient> {
  const auth = createMockAuth(null);
  await auth.signIn({ email: `${role}@example.com`, password: 'senha-teste', role });
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
}

function signedOut(): ApiClient {
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => Promise.resolve(null) });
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

function snapshot() {
  return JSON.stringify({
    events: db.events,
    exams: db.exams,
    answers: db.answers,
    students: db.students,
  });
}

function attendance(studentId: string): AttendanceToRemove {
  return { student_id: studentId, exam_id: examIdOf(studentId) };
}

/** A raw request, for bodies the typed functions never send. */
async function rawClose(api: ApiClient, eventId: string, body: unknown) {
  return failure(api.post(`/events/${eventId}/close`, body));
}

describe('simulated API: the exams of an event with their marks (#211)', () => {
  beforeEach(() => {
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('rn020 include=marked_count: the marks of each exam in progress, null in the decided ones, by name', async () => {
    holdInProgress(db, ANA, 0);
    holdInProgress(db, CARLA, 1);
    db.exams = db.exams.map((exam) =>
      exam.student_id === CARLA ? { ...exam, status: 'FAILED' as const } : exam,
    );
    const exams = await listEventExamsWithMarks(await apiAs('examiner'), OPEN);
    expect(exams.map((exam) => [exam.student_name, exam.status, exam.marked_count])).toEqual([
      ['Ana Souza', 'IN_PROGRESS', 0],
      ['Carla Mendes', 'FAILED', null],
      ['Helena Prado', 'IN_PROGRESS', 3],
    ]);
  });

  it('rn020 without the parameter the list has no marked_count', async () => {
    const exams = await listEventExams(await apiAs('examiner'), OPEN);
    expect(exams).toHaveLength(1);
    expect(exams[0]).not.toHaveProperty('marked_count');
  });

  it.each([
    'include=',
    'include=MARKED_COUNT',
    'include=marked_count&include=marked_count',
    'include=outra',
  ])('rn020 %s: 400 before reading the event', async (query) => {
    const api = await apiAs('examiner');
    for (const eventId of [OPEN, MISSING]) {
      const error = await failure(api.get(`/events/${eventId}/exams?${query}`));
      expect([error.status, error.message]).toEqual([400, 'Parâmetro include: use marked_count']);
    }
  });

  it('rn020 401, 403 and the 404 of the event', async () => {
    expect((await failure(listEventExamsWithMarks(signedOut(), OPEN))).status).toBe(401);
    const guardian = await failure(listEventExamsWithMarks(await apiAs('guardian'), OPEN));
    expect([guardian.status, guardian.message]).toEqual([403, 'Esta área é dos examinadores']);
    const missing = await failure(listEventExamsWithMarks(await apiAs('examiner'), MISSING));
    expect([missing.status, missing.message]).toEqual([404, 'Evento não encontrado']);
  });
});

describe('simulated API: closing an event removing the attendances (RN016, RN020, #211)', () => {
  beforeEach(() => {
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('rn020 200: the event closed, the exams and their marks gone, the students free again', async () => {
    holdInProgress(db, ANA, 2);
    const api = await apiAs('examiner');
    const result = await closeEventRemoving(api, OPEN, {
      remove_attendance_of: [attendance(HELENA), attendance(ANA)],
    });

    expect(result.removed_count).toBe(2);
    expect(result.event).toMatchObject({ id: OPEN, status: 'CLOSED', name: 'Exame novembro/2026' });
    expect(db.events.find((event) => event.id === OPEN)?.status).toBe('CLOSED');
    for (const studentId of [ANA, HELENA]) {
      const examId = examIdOf(studentId);
      expect(db.exams.some((exam) => exam.id === examId)).toBe(false);
      expect(db.answers.some((answer) => answer.exam_id === examId)).toBe(false);
      expect(db.students.find((item) => item.student.id === studentId)?.examCount).toBe(0);
      expect((await failure(getExamSheet(api, OPEN, studentId))).message).toBe(
        'Exame não encontrado',
      );
    }
    const students = await listStudents(api, { active: true });
    expect(students.find((student) => student.id === HELENA)?.exam_in_progress).toBeNull();
    // The decided exams of the other event stay.
    expect(db.exams.filter((exam) => exam.event_id === CLOSED)).toHaveLength(2);
  });

  it('rn016 the empty list closes an event with no exam in progress (removed_count 0)', async () => {
    db.exams = db.exams.map((exam) =>
      exam.status === 'IN_PROGRESS' ? { ...exam, status: 'APPROVED' as const } : exam,
    );
    const result = await closeEventRemoving(await apiAs('examiner'), OPEN, {
      remove_attendance_of: [],
    });
    expect(result).toMatchObject({ removed_count: 0, event: { status: 'CLOSED' } });
    // The decided exam is not touched.
    expect(db.exams.some((exam) => exam.id === examIdOf(HELENA))).toBe(true);
  });

  it('rn016 401, 403 and the 404 of the event come first', async () => {
    const before = snapshot();
    const body = { remove_attendance_of: [attendance(HELENA)] };
    expect((await failure(closeEventRemoving(signedOut(), OPEN, body))).status).toBe(401);
    const guardian = await failure(closeEventRemoving(await apiAs('guardian'), OPEN, body));
    expect([guardian.status, guardian.message]).toEqual([403, 'Esta área é dos examinadores']);
    const api = await apiAs('examiner');
    // The 404 of the event comes before the body.
    const missing = await rawClose(api, MISSING, 'não é objeto');
    expect([missing.status, missing.message]).toEqual([404, 'Evento não encontrado']);
    expect(snapshot()).toBe(before);
  });

  it.each([
    ['not an object', [], 'Corpo da requisição inválido: envie um objeto JSON'],
    ['without the field', {}, 'Campo obrigatório: Presenças a remover'],
    ['null', { remove_attendance_of: null }, 'Campo obrigatório: Presenças a remover'],
    ['not a list', { remove_attendance_of: 'x' }, 'Presenças a remover: valor inválido'],
    [
      'an item that is not an object',
      { remove_attendance_of: ['x'] },
      'Presenças a remover: valor inválido',
    ],
    [
      'an empty id',
      { remove_attendance_of: [{ student_id: '  ', exam_id: 'x' }] },
      'Presenças a remover: valor inválido',
    ],
    [
      'an id longer than 64',
      { remove_attendance_of: [{ student_id: 'a'.repeat(65), exam_id: 'x' }] },
      'Presenças a remover: valor inválido',
    ],
    [
      'the same student twice',
      { remove_attendance_of: [attendance(HELENA), attendance(HELENA)] },
      'Presenças a remover: aluno repetido',
    ],
    [
      'more than 33 (before looking at the items)',
      { remove_attendance_of: Array.from({ length: 34 }, () => 'x') },
      TOO_MANY,
    ],
  ])('rn020 400 for a body %s; nothing changes', async (_case, body, message) => {
    const before = snapshot();
    const error = await rawClose(await apiAs('examiner'), OPEN, body);
    expect([error.status, error.message]).toEqual([400, message]);
    expect(snapshot()).toBe(before);
  });

  it('rn016 409 "O evento já está encerrado." after the body checks', async () => {
    const api = await apiAs('examiner');
    const before = snapshot();
    const error = await failure(closeEventRemoving(api, CLOSED, { remove_attendance_of: [] }));
    expect([error.status, error.message]).toEqual([409, 'O evento já está encerrado.']);
    // An invalid body is still a 400 first.
    expect((await rawClose(api, CLOSED, {})).status).toBe(400);
    expect(snapshot()).toBe(before);
  });

  it.each([
    ['an exam in progress left out', () => ({ remove_attendance_of: [] })],
    [
      'a student without an exam in progress',
      () => ({ remove_attendance_of: [attendance(HELENA), attendance(ANA)] }),
    ],
    [
      'another exam id (removed and confirmed again)',
      () => ({ remove_attendance_of: [{ student_id: HELENA, exam_id: examIdOf(ANA) }] }),
    ],
    [
      'a decided exam',
      () => {
        db.exams = db.exams.map((exam) =>
          exam.id === examIdOf(HELENA) ? { ...exam, status: 'APPROVED' as const } : exam,
        );
        return { remove_attendance_of: [attendance(HELENA)] };
      },
    ],
  ])('rn020 409 "a lista mudou" for %s; nothing changes', async (_case, makeBody) => {
    const body = makeBody();
    const before = snapshot();
    const error = await failure(closeEventRemoving(await apiAs('examiner'), OPEN, body));
    expect([error.status, error.message]).toEqual([409, LIST_CHANGED]);
    expect(snapshot()).toBe(before);
  });
});

describe('simulated data of the browser (closingDemo, #211)', () => {
  it('rn020 the open event has two exams in progress, one with marks', async () => {
    db = createMockDb({ includeShowcase: true, closingDemo: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    const exams = await listEventExamsWithMarks(await apiAs('examiner'), OPEN);
    expect(exams.map((exam) => [exam.student_name, exam.marked_count])).toEqual([
      ['Carla Mendes', 0],
      ['Helena Prado', 3],
    ]);
    expect(db.students.find((item) => item.student.id === CARLA)?.examCount).toBe(1);
    // Without the option (the tests), Helena's is the only one.
    expect(
      createMockDb({ includeShowcase: true }).exams.filter((e) => e.status === 'IN_PROGRESS'),
    ).toHaveLength(1);
  });
});
