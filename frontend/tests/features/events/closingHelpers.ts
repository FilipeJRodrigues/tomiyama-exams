/**
 * Shared steps of the closing with exams in progress that removes their attendances (§ 6.5,
 * RN016, RN020, #211): the data of the open event, the two steps of the window and what was sent.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http } from 'msw';
import { expect, vi } from 'vitest';

import type { ExamWithMarkCount } from '../../../src/api/types';
import { MOCK_USER_IDS } from '../../../src/auth/mockConstants';
import { SECOND_STEP_ACTIVATION_DELAY_MS } from '../../../src/features/events/eventStatusChange';
import { MOCK_EVENT_IDS, mockRequirementId, type MockDb } from '../../../src/mocks/data';
import { server } from '../../msw-server';
import { EVENTS_URL } from './helpers';

/** "Exame novembro/2026", 21/11/2026, open; Helena's exam (3 marks) is in progress there. */
export const OPEN = MOCK_EVENT_IDS.open;
export const OPEN_NAME = 'Exame novembro/2026';
export const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';
export const BRUNO = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e02';
export const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
export const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';
export const OPEN_EXAMS_URL = `${EVENTS_URL}/${OPEN}/exams`;
export const CLOSE_URL = `${EVENTS_URL}/${OPEN}/close`;

export const FIRST_TITLE = 'Encerrar evento';
export const SECOND_TITLE = 'Encerrar evento e remover presenças';
export const CLOSE_ANYWAY = 'Encerrar mesmo assim';
export const SECOND_TEXT =
  'Estes alunos estão com o exame em andamento. Ao encerrar, a presença deles será removida e o andamento do exame será perdido.';
export const NO_PENDING = 'Nenhum aluno está mais com o exame em andamento.';
export const TOO_MANY =
  'Não é possível remover mais de 33 presenças ao encerrar o evento. Decida ou remova a presença de alguns alunos primeiro.';
export const LIST_CHANGED =
  'A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar.';
export const ALREADY_CLOSED = 'O evento já está encerrado.';
export const TRY_AGAIN = 'Outra alteração está em andamento. Tente de novo.';
export const BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
export const NETWORK =
  'Não foi possível falar com o servidor. Verifique a conexão e tente de novo.';
export const FAILURE = 'Não foi possível encerrar';
export const LIST_LABEL = 'Alunos com exame em andamento';

/** The 409 of the `PUT` with exams in progress, the text of the first step. */
export function refusal(count: number): string {
  const who = count === 1 ? '1 aluno' : `${String(count)} alunos`;
  return `Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de ${who} primeiro.`;
}

/** The id of the student's exam in the open event (fixed, as in the mock data). */
export function examIdOf(studentId: string): string {
  return `6f2c8d1e-4b3a-4c5d-9e6f-${OPEN.slice(-2)}${studentId.slice(-10)}`;
}

/** The student gets an exam in progress in the open event, with `marks` marks. */
export function holdInProgress(db: MockDb, studentId: string, marks: number): void {
  const template = db.exams.find((exam) => exam.id === examIdOf(HELENA));
  if (!template) throw new Error('sem o exame da Helena nos dados de vitrine');
  const id = examIdOf(studentId);
  db.exams.push({ ...template, id, student_id: studentId });
  db.answers.push(
    ...Array.from({ length: marks }, (_, index) => ({
      exam_id: id,
      requirement_id: mockRequirementId('Marrom', index + 1),
      correct: index % 2 === 0,
      marked_by: MOCK_USER_IDS.examiner,
      marked_at: '2026-11-21T13:30:00+00:00',
    })),
  );
  const item = db.students.find((candidate) => candidate.student.id === studentId);
  if (item) item.examCount += 1;
}

/** The sensei decides the student's exam in the open event elsewhere. */
export function decideExamOf(db: MockDb, studentId: string): void {
  db.exams = db.exams.map((exam) =>
    exam.id === examIdOf(studentId)
      ? {
          ...exam,
          status: 'APPROVED' as const,
          decided_by_id: exam.created_by,
          decided_at: '2026-11-21T15:00:00+00:00',
        }
      : exam,
  );
}

/** `count` exams in progress, as the API lists them with the marks (more than the limit). */
export function manyInProgress(count: number): ExamWithMarkCount[] {
  return Array.from({ length: count }, (_, index) => {
    const n = String(index + 1).padStart(2, '0');
    return {
      id: `6f2c8d1e-4b3a-4c5d-9e6f-0000000000${n}`,
      event_id: OPEN,
      student_id: `7d0c6a52-1f0e-4f9b-9a51-0000000000${n}`,
      target_belt_id: 'a6f1715c-fe65-5e06-aab3-20ae0fdc6fff',
      kind: 'BELT',
      status: 'IN_PROGRESS',
      decided_by_id: null,
      decided_at: null,
      notes: null,
      created_by: MOCK_USER_IDS.examiner,
      created_at: '2026-11-02T12:00:00+00:00',
      source_belt_id: null,
      source_belt_since: null,
      source_stripes: null,
      student_name: `Aluno ${n}`,
      marked_count: index,
    };
  });
}

export interface ClosingRequest {
  url: string;
  body: unknown;
}

/** Records every `POST /events/{id}/close` with its body, and lets the mock answer. */
export function recordClosings(): ClosingRequest[] {
  const requests: ClosingRequest[] = [];
  server.use(
    http.post(`${EVENTS_URL}/:id/close`, async ({ request }) => {
      const text = await request.clone().text();
      requests.push({ url: request.url, body: text ? (JSON.parse(text) as unknown) : null });
      return undefined;
    }),
  );
  return requests;
}

/** Records the reads of the exams of the open event with the marks (`include=marked_count`). */
export function recordMarkedReads(): string[] {
  const reads: string[] = [];
  server.use(
    http.get(OPEN_EXAMS_URL, ({ request }) => {
      if (new URL(request.url).searchParams.has('include')) reads.push(request.url);
      return undefined;
    }),
  );
  return reads;
}

/** The body of the closing for these students, in this order. */
export function closingBody(studentIds: readonly string[]) {
  return {
    remove_attendance_of: studentIds.map((studentId) => ({
      student_id: studentId,
      exam_id: examIdOf(studentId),
    })),
  };
}

/** "Encerrar evento {nome}" of the open event, then the first step with its count. */
export async function openFirstStep(user: UserEvent, count = 1): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
  const dialog = await screen.findByRole('dialog', { name: FIRST_TITLE });
  await within(dialog).findByRole('button', { name: CLOSE_ANYWAY });
  expect(dialog).toHaveTextContent(refusal(count));
  return dialog;
}

/**
 * The clock options of a file that goes through the second step: `Date` as before, and
 * `performance`, the clock of the delay of its buttons (`passActivationDelay`). Only these: the
 * timers stay real, so `waitFor` and `findBy*` keep working.
 */
export const CLOSING_FAKE_CLOCK = {
  toFake: ['Date', 'performance'],
  now: new Date(2026, 10, 2, 12),
} satisfies Parameters<typeof vi.useFakeTimers>[0];

/**
 * Lets the buttons of the second step take an activation (#211): they ignore it for
 * `SECOND_STEP_ACTIVATION_DELAY_MS` after they appear. Moves the fake clock of the file
 * (`CLOSING_FAKE_CLOCK`), with no waiting, and checks it moved.
 */
export function passActivationDelay(): void {
  const before = performance.now();
  vi.advanceTimersByTime(SECOND_STEP_ACTIVATION_DELAY_MS);
  expect(
    performance.now() - before,
    'o arquivo precisa do relógio falso com `performance` (CLOSING_FAKE_CLOCK)',
  ).toBeGreaterThanOrEqual(SECOND_STEP_ACTIVATION_DELAY_MS);
}

/** "Encerrar mesmo assim": the same dialog, now the second step. */
export async function toSecondStep(user: UserEvent, dialog: HTMLElement): Promise<HTMLElement> {
  await user.click(within(dialog).getByRole('button', { name: CLOSE_ANYWAY }));
  return screen.findByRole('dialog', { name: SECOND_TITLE });
}

/**
 * The second step with its list read (the destructive button is there) and its buttons ready:
 * the delay after they appear passed (`passActivationDelay`).
 */
export async function secondStepWithList(
  user: UserEvent,
  count = 1,
): Promise<{ dialog: HTMLElement; confirm: HTMLElement }> {
  const first = await openFirstStep(user, count);
  const dialog = await toSecondStep(user, first);
  const confirm = await within(dialog).findByRole('button', {
    name:
      count === 1
        ? 'Encerrar e remover 1 presença'
        : `Encerrar e remover ${String(count)} presenças`,
  });
  passActivationDelay();
  return { dialog, confirm };
}

/** The text of each item of the list of the second step, in screen order. */
export function listedStudents(dialog: HTMLElement): string[] {
  const list = within(dialog).getByRole('list', { name: LIST_LABEL });
  return within(list)
    .getAllByRole('listitem')
    .map((item) => item.textContent.trim());
}

/** The visible "Fechar" (the X of the title is also named "Fechar"). */
export function visibleClose(dialog: HTMLElement): HTMLElement | undefined {
  return within(dialog)
    .queryAllByRole('button', { name: 'Fechar' })
    .find((button) => button.textContent.trim() === 'Fechar');
}

/** The visible text of every button of the dialog (the X has none: its name is "Fechar"). */
export function buttonTexts(dialog: HTMLElement): string[] {
  return within(dialog)
    .getAllByRole('button')
    .map((button) => button.textContent.trim() || `[${button.getAttribute('aria-label') ?? '?'}]`);
}

/**
 * What a real browser does when the focused button becomes disabled (focus fixup): the focus
 * goes to the body. jsdom ignores `blur()` on a disabled button (see `ExamDayPage.focus-rule`).
 */
export function dropFocusToBody(): void {
  act(() => {
    const temp = document.createElement('div');
    temp.tabIndex = -1;
    document.body.append(temp);
    temp.focus();
    temp.remove();
  });
}

/** The focus is on an element of the page, never lost on the body (§ 6.7). */
export async function expectFocusOn(element: HTMLElement | undefined): Promise<void> {
  await waitFor(() => {
    expect(document.activeElement, 'o foco não se perde no body').not.toBe(document.body);
    expect(element).toHaveFocus();
  });
}
