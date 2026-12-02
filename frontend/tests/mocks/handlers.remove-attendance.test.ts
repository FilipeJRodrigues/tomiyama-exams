/**
 * The simulated API removes an attendance confirmed by mistake like the backend (RN020, #199,
 * `backend/README.md`, "Remoção de presença"): `DELETE /events/{id}/exams/{student_id}` answers
 * 204 and deletes the exam and its marks, freeing the student, in an open or a closed event (#210:
 * the closed one stays closed); the refusals come in the order of the README (401, 403, 404 of the
 * event, 404 of the exam, 409 decided), and nothing changes on a refusal.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient, type ApiClient } from '../../src/api/client';
import {
  confirmAttendance,
  getExamSheet,
  listEventExams,
  listStudents,
  removeAttendance,
  updateEvent,
} from '../../src/api/queries';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';

const OPEN = MOCK_EVENT_IDS.open;
const CLOSED = MOCK_EVENT_IDS.closed;
const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';
const ELIDA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e05';
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';
const HELENA_EXAM = `6f2c8d1e-4b3a-4c5d-9e6f-${OPEN.slice(-2)}${HELENA.slice(-10)}`;

let db: MockDb;

async function apiAs(role: 'examiner' | 'guardian'): Promise<ApiClient> {
  const auth = createMockAuth(null);
  await auth.signIn({ email: `${role}@example.com`, password: 'senha-teste', role });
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

function snapshot() {
  return JSON.stringify({ exams: db.exams, answers: db.answers, students: db.students });
}

function helena() {
  return db.students.find((item) => item.student.id === HELENA)!;
}

describe('simulated API: removal of an attendance (RN020, #199)', () => {
  beforeEach(() => {
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('rn020 204: the exam and its marks are gone, and the student is free again', async () => {
    const api = await apiAs('examiner');
    expect(db.answers.filter((answer) => answer.exam_id === HELENA_EXAM)).toHaveLength(3);
    expect(helena().examCount).toBe(1);

    await expect(removeAttendance(api, OPEN, HELENA)).resolves.toBeUndefined();

    expect(db.exams.some((exam) => exam.id === HELENA_EXAM)).toBe(false);
    expect(db.answers.some((answer) => answer.exam_id === HELENA_EXAM)).toBe(false);
    expect(helena().examCount).toBe(0);
    expect((await listEventExams(api, OPEN)).map((exam) => exam.student_id)).not.toContain(HELENA);
    const students = await listStudents(api, { active: true });
    expect(students.find((student) => student.id === HELENA)?.exam_in_progress).toBeNull();
    expect((await failure(getExamSheet(api, OPEN, HELENA))).message).toBe('Exame não encontrado');
  });

  it('rn020 after the removal: the event closes, and a new attendance is another exam with an empty sheet', async () => {
    const api = await apiAs('examiner');
    await removeAttendance(api, OPEN, HELENA);

    const again = await confirmAttendance(api, OPEN, HELENA);
    expect(again.id).not.toBe(HELENA_EXAM);
    const sheet = await getExamSheet(api, OPEN, HELENA);
    expect(sheet.summary.THEORY.marked + sheet.summary.PRACTICE.marked).toBe(0);

    await removeAttendance(api, OPEN, HELENA);
    const saved = await updateEvent(api, OPEN, { name: 'Exame novembro/2026', status: 'CLOSED' });
    expect(saved.status).toBe('CLOSED');
  });

  it('rn020 the same removal twice: 404 "Exame não encontrado"', async () => {
    const api = await apiAs('examiner');
    await removeAttendance(api, OPEN, HELENA);
    const refused = await failure(removeAttendance(api, OPEN, HELENA));
    expect([refused.status, refused.message]).toEqual([404, 'Exame não encontrado']);
  });

  it('rn020 refusals in the order of the README, and nothing changes', async () => {
    const before = snapshot();
    const anonymous = createApiClient({
      baseUrl: TEST_API_URL,
      getToken: () => Promise.resolve(null),
    });
    const examiner = await apiAs('examiner');
    const cases: [Promise<unknown>, number, string][] = [
      [removeAttendance(anonymous, OPEN, HELENA), 401, 'Sua sessão expirou. Entre de novo.'],
      [
        removeAttendance(await apiAs('guardian'), OPEN, HELENA),
        403,
        'Esta área é dos examinadores',
      ],
      [removeAttendance(examiner, 'evento-que-nao-existe', HELENA), 404, 'Evento não encontrado'],
      [removeAttendance(examiner, OPEN, ANA), 404, 'Exame não encontrado'],
      // Élida's exam was approved at the closed event: decided comes before closed.
      [removeAttendance(examiner, CLOSED, ELIDA), 409, 'Exame já decidido'],
    ];
    for (const [request, status, message] of cases) {
      const refused = await failure(request);
      expect([refused.status, refused.message]).toEqual([status, message]);
    }
    expect(snapshot()).toBe(before);
  });

  describe('closed event (#210, decision of 2026-12-02)', () => {
    beforeEach(() => {
      db.events = db.events.map((event) =>
        event.id === OPEN ? { ...event, status: 'CLOSED' as const } : event,
      );
    });

    it('rn020 an exam in progress in a closed event: 204, as in the open one, and the event stays closed', async () => {
      const api = await apiAs('examiner');
      await expect(removeAttendance(api, OPEN, HELENA)).resolves.toBeUndefined();

      expect(db.events.find((event) => event.id === OPEN)?.status).toBe('CLOSED');
      expect(db.exams.some((exam) => exam.id === HELENA_EXAM)).toBe(false);
      expect(db.answers.some((answer) => answer.exam_id === HELENA_EXAM)).toBe(false);
      expect(helena().examCount).toBe(0);
      const students = await listStudents(api, { active: true });
      expect(students.find((student) => student.id === HELENA)?.exam_in_progress).toBeNull();
    });

    it('rn016 after the removal the closed event still takes no attendance; another open event does', async () => {
      const api = await apiAs('examiner');
      await removeAttendance(api, OPEN, HELENA);

      const refused = await failure(confirmAttendance(api, OPEN, HELENA));
      expect([refused.status, refused.message]).toEqual([400, 'Evento encerrado']);
      await updateEvent(api, CLOSED, { name: 'Exame março/2026', status: 'OPEN' });
      const again = await confirmAttendance(api, CLOSED, HELENA);
      expect(again).toMatchObject({ event_id: CLOSED, student_id: HELENA, status: 'IN_PROGRESS' });
    });

    it('rn020 refusals in a closed event: 409 decided and 404, and nothing changes', async () => {
      const examiner = await apiAs('examiner');
      const before = snapshot();
      const cases: [Promise<unknown>, number, string][] = [
        [removeAttendance(examiner, CLOSED, ELIDA), 409, 'Exame já decidido'],
        [removeAttendance(examiner, OPEN, ANA), 404, 'Exame não encontrado'],
      ];
      for (const [request, status, message] of cases) {
        const refused = await failure(request);
        expect([refused.status, refused.message]).toEqual([status, message]);
      }
      expect(snapshot()).toBe(before);
    });
  });
});
