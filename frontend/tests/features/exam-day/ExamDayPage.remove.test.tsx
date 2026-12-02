/**
 * "Remover presença" on the exam day (§ 6.3, RN020, #199): an attendance confirmed by mistake is
 * undone without approving or failing the student.
 *
 * - Where the button shows: beside "Abrir exame" of a present student whose exam is in progress,
 *   with the event open or closed (#210); never for a decided exam or a student held in another
 *   event. The closed event itself is in `ExamDayPage.removeClosed.test.tsx`.
 * - The confirmation: reads the sheet once per opening (loading, 0, 1 and N marks, a failed read,
 *   the count frozen while open), "Cancelar" with the first focus, `Esc`.
 * - The 204: the notice, the row back to "Confirmar presença" with the focus (or the title), the
 *   reloads, and the exam never back (stale reload, the 201 kept by `mergeCreatedExams`).
 * - Each refusal: outdated (decided, removed elsewhere) → the message, only "Fechar" and the lists
 *   reload; "Tente de novo" and 503 → a new try; the focus a real browser drops. The event closed
 *   with the dialog open does not stop the removal (#210); the 400 "Evento encerrado" of an older
 *   API is still taken as outdated.
 * - Keyboard and the phone (390 px and 320 px).
 */
import { focusManager, type QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExamView, StudentView } from '../../../src/api/types';
import { MOCK_USER_IDS } from '../../../src/auth/mockConstants';
import {
  MOCK_EVENT_IDS,
  createMockDb,
  mockRequirementId,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import { decideInProgress, dialogGone, gate } from '../events/helpers';

const OPEN = MOCK_EVENT_IDS.open;
const CLOSED = MOCK_EVENT_IDS.closed;
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';
const HELENA_EXAM = `6f2c8d1e-4b3a-4c5d-9e6f-${OPEN.slice(-2)}${HELENA.slice(-10)}`;
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const TITLE = 'Remover presença';
const EVENTS_URL = `${TEST_API_URL}/events`;
const STUDENTS_URL = `${TEST_API_URL}/students`;
const OPEN_EXAMS_URL = `${EVENTS_URL}/${OPEN}/exams`;
const HELENA_URL = `${OPEN_EXAMS_URL}/${HELENA}`;

const REMOVE_HELENA = 'Remover presença de Helena Prado';
const CONFIRM_HELENA = 'Confirmar presença de Helena Prado';
const OPEN_HELENA = 'Abrir exame de Helena Prado';
const AFTER = 'O aluno volta a poder ter a presença confirmada.';
const QUESTION_0 = `Remover a presença de Helena Prado? O exame será apagado. ${AFTER}`;
const QUESTION_1 = `Remover a presença de Helena Prado? O exame e 1 marcação serão apagados. ${AFTER}`;
/** Helena's exam in the showcase data has 3 marks. */
const QUESTION_3 = `Remover a presença de Helena Prado? O exame e as 3 marcações serão apagados. ${AFTER}`;
const QUESTION_5 = `Remover a presença de Helena Prado? O exame e as 5 marcações serão apagados. ${AFTER}`;
const QUESTION_UNREAD = `Remover a presença de Helena Prado? O exame e as marcações feitas serão apagados. ${AFTER}`;
const NOTICE = 'Presença de Helena Prado removida.';
const FAILURE = 'Não foi possível remover a presença';
const TRY_AGAIN = 'Outra alteração deste exame está em andamento. Tente de novo.';
const BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';

let db: MockDb;

/** Helena's exam gets `count` marks (the first items of the Marrom sheet). */
function setHelenaMarks(count: number) {
  db.answers = [
    ...db.answers.filter((answer) => answer.exam_id !== HELENA_EXAM),
    ...Array.from({ length: count }, (_, index) => ({
      exam_id: HELENA_EXAM,
      requirement_id: mockRequirementId('Marrom', index + 1),
      correct: index % 2 === 0,
      marked_by: MOCK_USER_IDS.examiner,
      marked_at: '2026-11-21T13:30:00+00:00',
    })),
  ];
}

function helenaExamStored(): boolean {
  return db.exams.some((exam) => exam.id === HELENA_EXAM);
}

function setEventStatus(id: string, status: 'OPEN' | 'CLOSED') {
  db.events = db.events.map((event) => (event.id === id ? { ...event, status } : event));
}

/** The student gets an exam in progress in `eventId` (a copy of Helena's). */
function holdInProgress(studentId: string, eventId: string) {
  const template = db.exams.find((exam) => exam.id === HELENA_EXAM)!;
  db.exams.push({
    ...template,
    id: `6f2c8d1e-4b3a-4c5d-9e6f-${eventId.slice(-2)}${studentId.slice(-10)}`,
    event_id: eventId,
    student_id: studentId,
  });
}

function rowOf(name: string): HTMLElement {
  const table = screen.getByRole('table', { name: LIST });
  return within(table).getByRole('rowheader', { name }).closest('tr')!;
}

/** Accessible names of the buttons and links of an element, in order. */
function controls(element: HTMLElement): (string | null)[] {
  return Array.from(element.querySelectorAll('button, a[href]')).map((control) =>
    control.getAttribute('aria-label'),
  );
}

function filterRadio(name: RegExp) {
  return within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' })).getByRole('radio', {
    name,
  });
}

/** The visible "Fechar" (the X of the title is also named "Fechar"). */
function visibleClose(dialog: HTMLElement): HTMLElement | undefined {
  return within(dialog)
    .queryAllByRole('button', { name: 'Fechar' })
    .find((button) => button.textContent.trim() === 'Fechar');
}

/** The X of the title. */
function closeX(dialog: HTMLElement): HTMLElement | undefined {
  return within(dialog)
    .queryAllByRole('button', { name: 'Fechar' })
    .find((button) => button.textContent.trim() === '');
}

/**
 * What a real browser does when the focused button becomes disabled (focus fixup): the focus
 * goes to the body. jsdom ignores `blur()` on a disabled button (see `ExamDayPage.focus-rule`).
 */
function dropFocusToBody() {
  act(() => {
    const temp = document.createElement('div');
    temp.tabIndex = -1;
    document.body.append(temp);
    temp.focus();
    temp.remove();
  });
}

/** Every read and write on its way ended, and React drew what came back. */
async function settle(queryClient: QueryClient) {
  await waitFor(() => {
    expect(queryClient.isFetching() + queryClient.isMutating()).toBe(0);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Records the reads of the lists the exam day shows (students, the event's exams, events). */
function recordListReads() {
  const reads = { students: 0, exams: 0, events: 0 };
  server.use(
    http.get(STUDENTS_URL, () => {
      reads.students += 1;
      return undefined;
    }),
    http.get(OPEN_EXAMS_URL, () => {
      reads.exams += 1;
      return undefined;
    }),
    http.get(EVENTS_URL, () => {
      reads.events += 1;
      return undefined;
    }),
  );
  return reads;
}

async function openExamDay(route = ROUTE) {
  const rendered = await renderApp({ route, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: LIST });
  return rendered;
}

/** Opens the confirmation of Helena's row. */
async function openRemoval(route = ROUTE) {
  const rendered = await openExamDay(route);
  const trigger = within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA });
  await rendered.user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: TITLE });
  return { ...rendered, trigger, dialog };
}

/** The confirmation is ready (the sheet was read): its "Remover presença". */
async function confirmButton(dialog: HTMLElement): Promise<HTMLElement> {
  return within(dialog).findByRole('button', { name: TITLE });
}

describe('exam day, "Remover presença" (§ 6.3, RN020, #199)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('where the button shows', () => {
    it('rn020 a present student with the exam in progress in the open event: beside "Abrir exame"', async () => {
      await openExamDay();
      const row = rowOf('Helena Prado');
      expect(controls(row)).toEqual([OPEN_HELENA, REMOVE_HELENA]);
      const button = within(row).getByRole('button', { name: REMOVE_HELENA });
      expect(button).toHaveTextContent(/^Remover presença$/);
      // Secondary danger: `light` red; the icon is decorative.
      expect(button).toHaveAttribute('data-variant', 'light');
      expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      // Every other row: no "Remover presença".
      expect(screen.getAllByRole('button', { name: /^Remover presença de / })).toHaveLength(1);
    });

    it('rn020 not for a decided exam', async () => {
      decideInProgress(db);
      await openExamDay();
      expect(controls(rowOf('Helena Prado'))).toEqual([OPEN_HELENA]);
      expect(screen.queryByRole('button', { name: /^Remover presença/ })).toBeNull();
    });

    it('rn020 also in a closed event, with the exam in progress (#210, decision of 2026-12-02)', async () => {
      setEventStatus(OPEN, 'CLOSED');
      await openExamDay(`${ROUTE}?evento=${OPEN}`);
      expect(screen.getByRole('note')).toHaveTextContent('Evento encerrado');
      expect(controls(rowOf('Helena Prado'))).toEqual([OPEN_HELENA, REMOVE_HELENA]);
      expect(screen.getAllByRole('button', { name: /^Remover presença de / })).toHaveLength(1);
      // RN016: still no "Confirmar presença" in the closed event.
      expect(screen.queryByRole('button', { name: /^Confirmar presença/ })).toBeNull();
    });

    it('rn020 not for a student held by an exam in progress in another event', async () => {
      holdInProgress(CARLA, CLOSED);
      await openExamDay();
      expect(controls(rowOf('Carla Mendes'))).toEqual([
        'Abrir exame de Carla Mendes no evento Exame março/2026',
      ]);
    });

    it('rn020 not on the screen of another event, for the student held in the open one', async () => {
      await openExamDay(`${ROUTE}?evento=${CLOSED}`);
      expect(controls(rowOf('Helena Prado'))).toEqual([
        'Abrir exame de Helena Prado no evento Exame novembro/2026',
      ]);
      expect(screen.queryByRole('button', { name: /^Remover presença/ })).toBeNull();
    });
  });

  describe('the confirmation', () => {
    it('rn020 while the sheet loads: "Carregando as marcações do exame…" and only "Cancelar", with the focus', async () => {
      const held = gate();
      server.use(
        http.get(HELENA_URL, async () => {
          await held.wait;
          return undefined;
        }),
      );
      const { dialog } = await openRemoval();
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        'Carregando as marcações do exame…',
      );
      expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
      expect(dialog).not.toHaveTextContent('Remover a presença de');
      const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
      await waitFor(() => {
        expect(cancel).toHaveFocus();
      });

      held.release();
      expect(await confirmButton(dialog)).toBeEnabled();
      expect(dialog).toHaveTextContent(QUESTION_3);
      expect(within(dialog).queryByRole('status')).toBeNull();
      // The focus stays on "Cancelar" (destructive action).
      expect(cancel).toHaveFocus();
    });

    it.each([
      [0, QUESTION_0],
      [1, QUESTION_1],
      [3, QUESTION_3],
      [5, QUESTION_5],
    ])('rn020 the question counts the marks of the exam: %i', async (marks, question) => {
      setHelenaMarks(marks);
      const { dialog } = await openRemoval();
      await confirmButton(dialog);
      expect(within(dialog).getByText(question)).toBeVisible();
      expect(within(dialog).getByRole('heading', { name: TITLE })).toBeInTheDocument();
    });

    it('rn020 the read of the sheet failed: the question without the number, and the removal goes', async () => {
      server.use(
        http.get(HELENA_URL, () =>
          HttpResponse.json({ message: 'Erro no servidor. Tente de novo.' }, { status: 500 }),
        ),
      );
      const { user, dialog } = await openRemoval();
      const confirm = await confirmButton(dialog);
      expect(within(dialog).getByText(QUESTION_UNREAD)).toBeVisible();
      // The failed read is not an error of the removal.
      expect(within(dialog).queryByRole('alert')).toBeNull();

      await user.click(confirm);
      await dialogGone();
      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      expect(helenaExamStored()).toBe(false);
    });

    it('rn020 the count of the opening stays while the dialog is open: no new read', async () => {
      const reads: string[] = [];
      server.use(
        http.get(HELENA_URL, ({ request }) => {
          reads.push(request.url);
          return undefined;
        }),
      );
      const { dialog, queryClient } = await openRemoval();
      await confirmButton(dialog);
      expect(reads).toHaveLength(1);

      // Another examiner marks two more items, and the window gets the focus back.
      setHelenaMarks(5);
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await Promise.resolve();
      });
      await settle(queryClient);

      expect(reads, 'a janela não relê a ficha enquanto está aberta').toHaveLength(1);
      expect(dialog).toHaveTextContent(QUESTION_3);
    });

    it('rn020 each opening reads the sheet again', async () => {
      const { user, dialog } = await openRemoval();
      await confirmButton(dialog);
      expect(dialog).toHaveTextContent(QUESTION_3);
      await user.keyboard('{Escape}');
      await dialogGone();

      setHelenaMarks(1);
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const again = await screen.findByRole('dialog', { name: TITLE });
      await confirmButton(again);
      expect(again).toHaveTextContent(QUESTION_1);
    });
  });

  describe('the 204', () => {
    it('rn020 the dialog closes, the notice says so, and the row is back to "Confirmar presença", with the focus', async () => {
      const reads = recordListReads();
      const { user, dialog, queryClient } = await openRemoval();
      const before = { ...reads };
      await user.click(await confirmButton(dialog));
      await dialogGone();

      const notice = screen.getByRole('status');
      expect(notice).toHaveTextContent(NOTICE);
      expect(notice).toHaveAttribute('data-variant', 'light');
      expect(within(notice).getByRole('button', { name: 'Fechar aviso' })).toBeInTheDocument();
      const row = rowOf('Helena Prado');
      const confirm = within(row).getByRole('button', { name: CONFIRM_HELENA });
      expect(controls(row)).toEqual([CONFIRM_HELENA]);
      expect(row).not.toHaveTextContent('Presente');
      await waitFor(() => {
        expect(confirm).toHaveFocus();
      });
      expect(filterRadio(/^Presentes \(0\)$/)).toBeInTheDocument();
      expect(helenaExamStored()).toBe(false);
      expect(db.answers.some((answer) => answer.exam_id === HELENA_EXAM)).toBe(false);

      // The students and the event's exams reload.
      await settle(queryClient);
      expect(reads.students).toBeGreaterThan(before.students);
      expect(reads.exams).toBeGreaterThan(before.exams);
    });

    it('rn020 with the "Presentes" filter the row leaves, and the focus goes to the title', async () => {
      const { user } = await openExamDay();
      await user.click(filterRadio(/^Presentes/));
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      await user.click(await confirmButton(dialog));
      await dialogGone();

      expect(screen.getByText('Nenhum aluno encontrado.')).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByRole('heading', { level: 1, name: 'Dia do exame' })).toHaveFocus();
      });
    });

    it('rn020 a stale reload after the 204 does not bring the exam back', async () => {
      const { user, dialog, queryClient } = await openRemoval();
      // The lists as they were before the removal: the next reads come back like this.
      const staleExams = queryClient.getQueryData<ExamView[]>(['events', OPEN, 'exams'])!;
      const staleStudents = queryClient.getQueriesData<StudentView[]>({
        queryKey: ['students'],
      })[0]?.[1];
      if (!staleStudents) throw new Error('sem a lista de alunos em cache');
      expect(staleStudents.find((student) => student.id === HELENA)?.exam_in_progress).toEqual(
        expect.objectContaining({ exam_id: HELENA_EXAM, event_id: OPEN }),
      );
      server.use(
        http.get(OPEN_EXAMS_URL, () => HttpResponse.json(staleExams)),
        http.get(STUDENTS_URL, () => HttpResponse.json(staleStudents)),
      );
      await user.click(await confirmButton(dialog));
      await dialogGone();
      await settle(queryClient);

      const row = rowOf('Helena Prado');
      expect(controls(row)).toEqual([CONFIRM_HELENA]);
      expect(row).not.toHaveTextContent('Presente');
      expect(filterRadio(/^Presentes \(0\)$/)).toBeInTheDocument();
    });

    it('rn020 an exam confirmed in this session (the 201 kept over stale reloads) does not come back after its removal', async () => {
      // Every read of the event's exams comes as at the start (stale): without Ana.
      const startExams = db.exams
        .filter((exam) => exam.event_id === OPEN)
        .map((exam) => ({ ...exam, student_name: 'Helena Prado' }));
      server.use(http.get(OPEN_EXAMS_URL, () => HttpResponse.json(startExams)));
      const { user, queryClient } = await openExamDay();
      await user.click(
        within(rowOf('Ana Souza')).getByRole('button', { name: 'Confirmar presença de Ana Souza' }),
      );
      const remove = await within(rowOf('Ana Souza')).findByRole('button', {
        name: 'Remover presença de Ana Souza',
      });
      await settle(queryClient);
      // The reload came without Ana's exam; the 201 keeps it on the screen.
      expect(controls(rowOf('Ana Souza'))).toEqual([
        'Abrir exame de Ana Souza',
        'Remover presença de Ana Souza',
      ]);

      await user.click(remove);
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      await user.click(await confirmButton(dialog));
      await dialogGone();
      await settle(queryClient);
      expect(controls(rowOf('Ana Souza'))).toEqual(['Confirmar presença de Ana Souza']);

      // Confirmed again: another exam, which shows (the reload is still stale).
      await user.click(
        within(rowOf('Ana Souza')).getByRole('button', { name: 'Confirmar presença de Ana Souza' }),
      );
      await within(rowOf('Ana Souza')).findByRole('link', { name: 'Abrir exame de Ana Souza' });
      await settle(queryClient);
      expect(controls(rowOf('Ana Souza'))).toEqual([
        'Abrir exame de Ana Souza',
        'Remover presença de Ana Souza',
      ]);
    });
  });

  describe('refusals', () => {
    it.each([
      {
        what: '409 "Exame já decidido"',
        change: () => {
          decideInProgress(db);
        },
        message: 'Exame já decidido',
        focus: { role: 'link', name: OPEN_HELENA },
      },
      {
        what: '404 "Exame não encontrado"',
        change: () => {
          db.exams = db.exams.filter((exam) => exam.id !== HELENA_EXAM);
        },
        message: 'Exame não encontrado',
        focus: { role: 'button', name: CONFIRM_HELENA },
      },
    ])(
      'rn020 $what: the message, only "Fechar" with the focus, and the lists reload',
      async ({ change, message, focus }) => {
        const reads = recordListReads();
        const { user, dialog, queryClient } = await openRemoval();
        const confirm = await confirmButton(dialog);
        // The situation changes elsewhere while the dialog is open.
        change();
        const before = { ...reads };
        await user.click(confirm);

        const alert = await within(dialog).findByRole('alert');
        expect(alert).toHaveTextContent(FAILURE);
        expect(alert).toHaveTextContent(message);
        expect(dialog).not.toHaveTextContent(QUESTION_3);
        expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
        expect(within(dialog).queryByRole('button', { name: 'Cancelar' })).toBeNull();
        const close = visibleClose(dialog);
        await waitFor(() => {
          expect(close).toHaveFocus();
        });

        await settle(queryClient);
        expect(reads.students).toBeGreaterThan(before.students);
        expect(reads.exams).toBeGreaterThan(before.exams);
        expect(reads.events).toBeGreaterThan(before.events);
        // The row caught up with the API: no "Remover presença" any more.
        expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();

        await user.keyboard('{Enter}');
        await dialogGone();
        await waitFor(() => {
          expect(
            within(rowOf('Helena Prado')).getByRole(focus.role, { name: focus.name }),
          ).toHaveFocus();
        });
        expect(screen.queryByText(NOTICE)).toBeNull();
      },
    );

    it('rn020 the event closed while the dialog is open: the removal goes (204), never as a changed situation (#210)', async () => {
      const { user, dialog, queryClient } = await openRemoval();
      const confirm = await confirmButton(dialog);
      // Another examiner closes the event while the dialog is open.
      setEventStatus(OPEN, 'CLOSED');
      await user.click(confirm);
      await dialogGone();

      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(helenaExamStored()).toBe(false);
      expect(db.events.find((event) => event.id === OPEN)?.status).toBe('CLOSED');
      expect(
        within(rowOf('Helena Prado')).queryByRole('button', { name: REMOVE_HELENA }),
      ).toBeNull();
      await settle(queryClient);
      // The focus is never lost: on what the row has, or on the title (§ 6.7).
      const title = screen.getByRole('heading', { level: 1, name: 'Dia do exame' });
      const confirmHere = within(rowOf('Helena Prado')).queryByRole('button', {
        name: CONFIRM_HELENA,
      });
      expect([title, confirmHere]).toContain(document.activeElement);
    });

    it('rn020 an older API still answering 400 "Evento encerrado" (during the deploy): the message, only "Fechar", and the lists reload', async () => {
      const reads = recordListReads();
      const { user, dialog, queryClient } = await openRemoval();
      const confirm = await confirmButton(dialog);
      setEventStatus(OPEN, 'CLOSED');
      server.use(
        http.delete(
          HELENA_URL,
          () => HttpResponse.json({ message: 'Evento encerrado' }, { status: 400 }),
          { once: true },
        ),
      );
      const before = { ...reads };
      await user.click(confirm);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(FAILURE);
      expect(alert).toHaveTextContent('Evento encerrado');
      expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
      expect(within(dialog).queryByRole('button', { name: 'Cancelar' })).toBeNull();
      await waitFor(() => {
        expect(visibleClose(dialog)).toHaveFocus();
      });

      await settle(queryClient);
      expect(reads.students).toBeGreaterThan(before.students);
      expect(reads.exams).toBeGreaterThan(before.exams);
      expect(reads.events).toBeGreaterThan(before.events);
      expect(screen.getByRole('note')).toHaveTextContent('Evento encerrado');
      expect(helenaExamStored()).toBe(true);

      // The closed event keeps "Remover presença" (#210): the focus goes back to it.
      await user.keyboard('{Enter}');
      await dialogGone();
      await waitFor(() => {
        expect(
          within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
        ).toHaveFocus();
      });
    });

    it.each([
      { status: 409, message: TRY_AGAIN },
      { status: 503, message: BUSY },
    ])(
      'rn020 $status "$message": the message, the question and "Remover presença" for a new try',
      async ({ status, message }) => {
        server.use(
          http.delete(HELENA_URL, () => HttpResponse.json({ message }, { status }), {
            once: true,
          }),
        );
        const { user, dialog } = await openRemoval();
        const confirm = await confirmButton(dialog);
        await user.click(confirm);

        const alert = await within(dialog).findByRole('alert');
        expect(alert).toHaveTextContent(FAILURE);
        expect(alert).toHaveTextContent(message);
        expect(dialog).toHaveTextContent(QUESTION_3);
        expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeEnabled();
        await waitFor(() => {
          expect(confirm).toBeEnabled();
        });
        expect(confirm).toHaveFocus();
        expect(helenaExamStored()).toBe(true);

        await user.click(confirm);
        await dialogGone();
        expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
        expect(helenaExamStored()).toBe(false);
      },
    );

    it('rn020 "Sem permissão" for a 403, with the API message', async () => {
      server.use(
        http.delete(HELENA_URL, () =>
          HttpResponse.json({ message: 'Esta área é dos examinadores' }, { status: 403 }),
        ),
      );
      const { user, dialog } = await openRemoval();
      await user.click(await confirmButton(dialog));
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Sem permissão');
      expect(alert).toHaveTextContent('Esta área é dos examinadores');
      expect(helenaExamStored()).toBe(true);
    });

    it.each([
      { what: '503', outdated: false },
      { what: '409 "Exame já decidido"', outdated: true },
    ])(
      'rn020 a real browser takes the focus from the busy "Remover presença"; after the $what it comes back to the dialog',
      async ({ outdated }) => {
        const hold = gate();
        server.use(
          http.delete(
            HELENA_URL,
            async () => {
              await hold.wait;
              if (outdated) return undefined;
              return HttpResponse.json({ message: BUSY }, { status: 503 });
            },
            { once: true },
          ),
        );
        const { user, dialog } = await openRemoval();
        const confirm = await confirmButton(dialog);
        await user.click(confirm);
        if (outdated) decideInProgress(db);
        dropFocusToBody();
        expect(document.body).toHaveFocus();

        hold.release();
        await within(dialog).findByRole('alert');
        await waitFor(() => {
          expect(outdated ? visibleClose(dialog) : confirm).toHaveFocus();
        });
      },
    );
  });

  describe('closing without removing', () => {
    it('rn020 Esc closes; the focus goes back to the row\'s "Remover presença"', async () => {
      const { user, dialog, trigger } = await openRemoval();
      await confirmButton(dialog);
      await user.keyboard('{Escape}');
      await dialogGone();
      expect(trigger).toHaveFocus();
      expect(helenaExamStored()).toBe(true);
      expect(screen.queryByText(NOTICE)).toBeNull();
    });

    it('rn020 "Cancelar" closes; the focus goes back to the row\'s "Remover presença"', async () => {
      const { user, dialog, trigger } = await openRemoval();
      await confirmButton(dialog);
      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      await dialogGone();
      expect(trigger).toHaveFocus();
      expect(helenaExamStored()).toBe(true);
    });

    it('rn020 while the removal is on its way, "Cancelar", the X and Esc do nothing', async () => {
      const hold = gate();
      server.use(
        http.delete(HELENA_URL, async () => {
          await hold.wait;
          return undefined;
        }),
      );
      const { user, dialog } = await openRemoval();
      const confirm = await confirmButton(dialog);
      await user.click(confirm);
      await waitFor(() => {
        expect(confirm).toHaveAttribute('data-loading', 'true');
      });
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeDisabled();
      expect(closeX(dialog)).toBeDisabled();
      await user.keyboard('{Escape}');
      expect(screen.getByRole('dialog', { name: TITLE })).toBeInTheDocument();

      hold.release();
      await dialogGone();
      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
    });
  });

  it('rn020 keyboard: Tab reaches "Remover presença", Enter opens with the focus on "Cancelar", Tab and Enter remove, and the focus lands on "Confirmar presença"', async () => {
    const { user } = await openExamDay();
    const link = within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA });
    act(() => {
      link.focus();
    });
    await user.tab();
    const trigger = within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA });
    expect(trigger).toHaveFocus();

    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: TITLE });
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });
    const confirm = await confirmButton(dialog);
    await user.tab();
    expect(confirm).toHaveFocus();

    await user.keyboard('{Enter}');
    await dialogGone();
    await waitFor(() => {
      expect(
        within(rowOf('Helena Prado')).getByRole('button', { name: CONFIRM_HELENA }),
      ).toHaveFocus();
    });
  });

  it.each([390, 320])(
    'rn020 at %i px: the card has both actions on a line that wraps, the dialog is full screen, and the focus lands on the card',
    async (width) => {
      setViewportWidth(width);
      const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
      const list = await screen.findByRole('list', { name: LIST });
      const card = within(list)
        .getAllByRole('listitem')
        .find((item) => within(item).queryByRole('heading', { name: 'Helena Prado' }))!;
      expect(controls(card)).toEqual([OPEN_HELENA, REMOVE_HELENA]);
      const trigger = within(card).getByRole('button', { name: REMOVE_HELENA });
      // Mantine's `Group` wraps: the second button goes under the first where both do not fit.
      expect(trigger.parentElement?.style.getPropertyValue('--group-wrap')).toBe('wrap');

      await user.click(trigger);
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      expect(dialog).toHaveAttribute('data-full-screen', 'true');
      expect(
        within(dialog)
          .getByRole('button', { name: 'Cancelar' })
          .parentElement?.style.getPropertyValue('--group-wrap'),
      ).toBe('wrap');
      await user.click(await confirmButton(dialog));
      await dialogGone();

      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      await waitFor(() => {
        expect(within(card).getByRole('button', { name: CONFIRM_HELENA })).toHaveFocus();
      });
    },
  );

  it('rn020 the examiner may confirm the attendance again right after removing it', async () => {
    const { user, dialog } = await openRemoval();
    await user.click(await confirmButton(dialog));
    await dialogGone();
    const confirm = within(rowOf('Helena Prado')).getByRole('button', { name: CONFIRM_HELENA });
    await user.click(confirm);

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Presença de Helena Prado confirmada.',
    );
    await within(rowOf('Helena Prado')).findByRole('link', { name: OPEN_HELENA });
    expect(
      db.exams.filter((exam) => exam.student_id === HELENA && exam.event_id === OPEN),
    ).toHaveLength(1);
    expect(helenaExamStored(), 'outro exame, com outro id').toBe(false);
  });
});
