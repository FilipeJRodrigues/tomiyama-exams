/**
 * The simulated API follows the etapa 1 of #198 (`backend/README.md`): `exam_in_progress` in each
 * student of `GET /students` (and only there), the 409 of the attendance of a student held by an
 * exam in progress in another event, naming that event (RN005), and the 409 of closing an open
 * event with exams in progress (RN008a, RN016).
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient } from '../../src/api/client';
import {
  confirmAttendance,
  createEvent,
  getStudent,
  listStudents,
  updateEvent,
} from '../../src/api/queries';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';

const OPEN = MOCK_EVENT_IDS.open;
const CLOSED = MOCK_EVENT_IDS.closed;
const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';
const HELENA_EXAM = `6f2c8d1e-4b3a-4c5d-9e6f-${OPEN.slice(-2)}${HELENA.slice(-10)}`;

let db: MockDb;

async function examinerApi() {
  const auth = createMockAuth(null);
  await auth.signIn({ email: 'pessoa@example.com', password: 'senha-teste', role: 'examiner' });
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

/** The student gets an exam in progress in `eventId` (a copy of Helena's). */
function holdInProgress(studentId: string, eventId: string) {
  const template = db.exams.find((exam) => exam.status === 'IN_PROGRESS')!;
  db.exams.push({
    ...template,
    id: `exame-${studentId}-${eventId}`,
    event_id: eventId,
    student_id: studentId,
  });
}

function stored(id: string) {
  return db.events.find((event) => event.id === id);
}

describe('simulated API: exam in progress (RN005, RN008a, RN016, #198)', () => {
  beforeEach(() => {
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('rn005 GET /students brings exam_in_progress with the event name and date, null without one', async () => {
    holdInProgress(CARLA, CLOSED);
    const students = await listStudents(await examinerApi(), { active: true });
    const of = (id: string) => students.find((student) => student.id === id)?.exam_in_progress;

    expect(of(HELENA)).toEqual({
      exam_id: HELENA_EXAM,
      event_id: OPEN,
      event_name: 'Exame novembro/2026',
      event_date: '2026-11-21',
    });
    expect(of(CARLA)).toMatchObject({
      event_id: CLOSED,
      event_name: 'Exame março/2026',
      event_date: '2026-03-01',
    });
    expect(of(ANA)).toBeNull();
    for (const student of students) expect(student).toHaveProperty('exam_in_progress');
  });

  it('rn005 the event not found comes as null fields, with the exam id', async () => {
    holdInProgress(ANA, '5e1b7c2a-3d4f-4a6b-8c9d-0e1f2a3b4cff');
    const students = await listStudents(await examinerApi());
    expect(students.find((student) => student.id === ANA)?.exam_in_progress).toEqual({
      exam_id: `exame-${ANA}-5e1b7c2a-3d4f-4a6b-8c9d-0e1f2a3b4cff`,
      event_id: null,
      event_name: null,
      event_date: null,
    });
  });

  it('rn005 only the list has it: GET /students/{id} answers without exam_in_progress', async () => {
    const student = await getStudent(await examinerApi(), HELENA);
    expect(student).not.toHaveProperty('exam_in_progress');
  });

  it('rn005 the decision takes it away', async () => {
    db.exams = db.exams.map((exam) =>
      exam.student_id === HELENA ? { ...exam, status: 'APPROVED' as const } : exam,
    );
    const students = await listStudents(await examinerApi());
    expect(students.find((student) => student.id === HELENA)?.exam_in_progress).toBeNull();
  });

  it('rn005 the attendance of a student held in another event is refused with 409 naming it', async () => {
    const api = await examinerApi();
    const other = await createEvent(api, { name: 'Exame dezembro/2026', exam_date: '2026-12-12' });
    const error = await failure(confirmAttendance(api, other.id, HELENA));
    expect(error.status).toBe(409);
    expect(error.message).toBe(
      'O aluno já tem um exame em andamento no evento Exame novembro/2026 (21/11/2026). Decida esse exame ou remova a presença primeiro.',
    );
    expect(db.exams.filter((exam) => exam.event_id === other.id)).toEqual([]);
  });

  it('rn005 with the event not found, the refusal does not name it', async () => {
    holdInProgress(ANA, '5e1b7c2a-3d4f-4a6b-8c9d-0e1f2a3b4cff');
    const error = await failure(confirmAttendance(await examinerApi(), OPEN, ANA));
    expect(error.status).toBe(409);
    expect(error.message).toBe('O aluno já tem um exame em andamento em outro evento.');
  });

  it('rn005 "Presença já confirmada" comes first in the event of the exam', async () => {
    const error = await failure(confirmAttendance(await examinerApi(), OPEN, HELENA));
    expect(error.status).toBe(409);
    expect(error.message).toBe('Presença já confirmada neste evento');
  });

  it('rn016 closing an open event with exams in progress: 409 with the count, nothing saved', async () => {
    const api = await examinerApi();
    let error = await failure(updateEvent(api, OPEN, { name: 'Outro nome', status: 'CLOSED' }));
    expect(error.status).toBe(409);
    expect(error.message).toBe(
      'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.',
    );
    expect(stored(OPEN)).toMatchObject({ name: 'Exame novembro/2026', status: 'OPEN' });

    holdInProgress(ANA, OPEN);
    error = await failure(
      updateEvent(api, OPEN, { name: 'Exame novembro/2026', status: 'CLOSED' }),
    );
    expect(error.message).toBe(
      'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 2 alunos primeiro.',
    );
    expect(stored(OPEN)?.status).toBe('OPEN');
  });

  it('rn016 still accepted: renaming the open event, closing after the decision, renaming and reopening a closed event', async () => {
    const api = await examinerApi();
    // Data from before the closing guard: an exam still in progress in the closed event.
    holdInProgress(CARLA, CLOSED);

    await updateEvent(api, OPEN, { name: 'Exame novembro', status: 'OPEN' });
    expect(stored(OPEN)).toMatchObject({ name: 'Exame novembro', status: 'OPEN' });

    await updateEvent(api, CLOSED, { name: 'Exame março', status: 'CLOSED' });
    expect(stored(CLOSED)).toMatchObject({ name: 'Exame março', status: 'CLOSED' });
    await updateEvent(api, CLOSED, { name: 'Exame março', status: 'OPEN' });
    expect(stored(CLOSED)?.status).toBe('OPEN');

    db.exams = db.exams.map((exam) =>
      exam.event_id === OPEN ? { ...exam, status: 'FAILED' as const } : exam,
    );
    await updateEvent(api, OPEN, { name: 'Exame novembro', status: 'CLOSED' });
    expect(stored(OPEN)?.status).toBe('CLOSED');
  });
});
