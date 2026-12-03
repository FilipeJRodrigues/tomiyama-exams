/**
 * "Remover presença" in a closed event (§ 6.3, RN020, RN008a, RN016, #210, decision of
 * 2026-12-02): an exam held in progress in a closed event (the case of the event closed before
 * the lock of #198) has the attendance removed there, without reopening the event.
 *
 * - Where the button shows: beside "Abrir exame" of the exam in progress, in the table and in
 *   the cards of the phone; never for a decided exam or a student held in another event; still
 *   no "Confirmar presença" (RN016), and the note of the closed event stays as it was.
 * - The question: the last sentence says the student is free for another event (0, 1 and N
 *   marks, and a failed read of the sheet).
 * - The 204: the notice, the row as before the attendance but with no action (closed event), the
 *   event still closed, and the focus on the title, never on the page (§ 6.7).
 * - The refusals: 409 decided and 404 → only "Fechar" and the lists reload; 409 "Tente de novo"
 *   and 503 → a new try. The event reopened while the dialog is open does not stop the removal.
 */
import type { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { decideInProgress, dialogGone } from '../events/helpers';

/** The event of the screen: closed here, with Helena's exam still in progress in it. */
const HERE = MOCK_EVENT_IDS.open;
const OTHER = MOCK_EVENT_IDS.closed;
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';
const HELENA_EXAM = `6f2c8d1e-4b3a-4c5d-9e6f-${HERE.slice(-2)}${HELENA.slice(-10)}`;
const ROUTE = `/dia-do-exame?evento=${HERE}`;
const LIST = 'Alunos do evento';
const TITLE = 'Remover presença';
const EVENTS_URL = `${TEST_API_URL}/events`;
const STUDENTS_URL = `${TEST_API_URL}/students`;
const HERE_EXAMS_URL = `${EVENTS_URL}/${HERE}/exams`;
const HELENA_URL = `${HERE_EXAMS_URL}/${HELENA}`;

const REMOVE_HELENA = 'Remover presença de Helena Prado';
const OPEN_HELENA = 'Abrir exame de Helena Prado';
const NOTE = 'Evento encerradoA presença não pode mais ser confirmada neste evento.';
const AFTER = 'O aluno fica livre para ter a presença confirmada em outro evento.';
const QUESTION_0 = `Remover a presença de Helena Prado? O exame será apagado. ${AFTER}`;
const QUESTION_1 = `Remover a presença de Helena Prado? O exame e 1 marcação serão apagados. ${AFTER}`;
/** Helena's exam in the showcase data has 3 marks. */
const QUESTION_3 = `Remover a presença de Helena Prado? O exame e as 3 marcações serão apagados. ${AFTER}`;
const QUESTION_5 = `Remover a presença de Helena Prado? O exame e as 5 marcações serão apagados. ${AFTER}`;
const QUESTION_UNREAD = `Remover a presença de Helena Prado? O exame e as marcações feitas serão apagados. ${AFTER}`;
const OPEN_EVENT_SENTENCE = 'O aluno volta a poder ter a presença confirmada.';
const NOTICE = 'Presença de Helena Prado removida.';
const FAILURE = 'Não foi possível remover a presença';
const TRY_AGAIN = 'Outra alteração deste exame está em andamento. Tente de novo.';
const BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';

let db: MockDb;

function setEventStatus(id: string, status: 'OPEN' | 'CLOSED') {
  db.events = db.events.map((event) => (event.id === id ? { ...event, status } : event));
}

function eventStatus(id: string) {
  return db.events.find((event) => event.id === id)?.status;
}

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

function cardOf(name: string): HTMLElement {
  const list = screen.getByRole('list', { name: LIST });
  return within(list)
    .getAllByRole('listitem')
    .find((item) => within(item).queryByRole('heading', { name }))!;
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

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: 'Dia do exame' });
}

function describeFocus(): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'body (foco perdido)';
  return `${active.tagName.toLowerCase()} "${active.getAttribute('aria-label') ?? active.textContent}"`;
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
    http.get(HERE_EXAMS_URL, () => {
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
async function openRemoval() {
  const rendered = await openExamDay();
  const trigger = within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA });
  await rendered.user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: TITLE });
  return { ...rendered, trigger, dialog };
}

/** The confirmation is ready (the sheet was read): its "Remover presença". */
async function confirmButton(dialog: HTMLElement): Promise<HTMLElement> {
  return within(dialog).findByRole('button', { name: TITLE });
}

describe('exam day, "Remover presença" in a closed event (§ 6.3, RN020, #210)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    // The event was closed with Helena's exam still in progress (data from before #198).
    setEventStatus(HERE, 'CLOSED');
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('where the button shows', () => {
    it('rn020 the exam in progress of a closed event: "Remover presença" beside "Abrir exame", and the note as it was', async () => {
      await openExamDay();
      expect(screen.getByRole('note')).toHaveTextContent(NOTE);
      const row = rowOf('Helena Prado');
      expect(row).toHaveTextContent('Presente · Em andamento');
      expect(controls(row)).toEqual([OPEN_HELENA, REMOVE_HELENA]);
      const button = within(row).getByRole('button', { name: REMOVE_HELENA });
      expect(button).toHaveTextContent(/^Remover presença$/);
      expect(button).toHaveAttribute('data-variant', 'light');
      expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      expect(screen.getAllByRole('button', { name: /^Remover presença de / })).toHaveLength(1);
    });

    it('rn016 still no "Confirmar presença" in the closed event', async () => {
      await openExamDay();
      expect(screen.queryAllByRole('button', { name: /^Confirmar presença/ })).toHaveLength(0);
      // Eligible without exam: no action at all.
      expect(controls(rowOf('Ana Souza'))).toEqual([]);
    });

    it('rn020 never for a decided exam in the closed event', async () => {
      decideInProgress(db);
      await openExamDay();
      expect(controls(rowOf('Helena Prado'))).toEqual([OPEN_HELENA]);
      expect(screen.queryByRole('button', { name: /^Remover presença/ })).toBeNull();
    });

    it('rn020 never for a student held in another event, closed as well; each closed event removes its own exam', async () => {
      holdInProgress(CARLA, OTHER);
      const { user } = await openExamDay();
      expect(controls(rowOf('Carla Mendes'))).toEqual([
        'Abrir exame de Carla Mendes no evento Exame março/2026',
      ]);

      // The other closed event: Carla's exam is this one's; Helena is held in the first.
      await user.selectOptions(screen.getByRole('combobox', { name: 'Evento' }), OTHER);
      await waitFor(() => {
        expect(controls(rowOf('Carla Mendes'))).toEqual([
          'Abrir exame de Carla Mendes',
          'Remover presença de Carla Mendes',
        ]);
      });
      expect(controls(rowOf('Helena Prado'))).toEqual([
        'Abrir exame de Helena Prado no evento Exame novembro/2026',
      ]);
      expect(screen.getByRole('note')).toHaveTextContent(NOTE);
    });
  });

  describe('the question', () => {
    it.each([
      [0, QUESTION_0],
      [1, QUESTION_1],
      [3, QUESTION_3],
      [5, QUESTION_5],
    ])(
      'rn020 with %i marks: the last sentence says the student is free for another event',
      async (marks, question) => {
        setHelenaMarks(marks);
        const { dialog } = await openRemoval();
        await confirmButton(dialog);
        expect(within(dialog).getByText(question)).toBeVisible();
        expect(dialog).not.toHaveTextContent(OPEN_EVENT_SENTENCE);
        expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
      },
    );

    it('rn020 the read of the sheet failed: the question without the number, and the removal goes', async () => {
      server.use(
        http.get(HELENA_URL, () =>
          HttpResponse.json({ message: 'Erro no servidor. Tente de novo.' }, { status: 500 }),
        ),
      );
      const { user, dialog } = await openRemoval();
      const confirm = await confirmButton(dialog);
      expect(within(dialog).getByText(QUESTION_UNREAD)).toBeVisible();
      expect(within(dialog).queryByRole('alert')).toBeNull();

      await user.click(confirm);
      await dialogGone();
      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      expect(helenaExamStored()).toBe(false);
    });
  });

  describe('the 204', () => {
    it('rn020 the notice, the row as before the attendance with no action, the event still closed, and the focus on the title', async () => {
      const reads = recordListReads();
      const { user, dialog, queryClient } = await openRemoval();
      const before = { ...reads };
      await user.click(await confirmButton(dialog));
      await dialogGone();

      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      const row = rowOf('Helena Prado');
      expect(row).toHaveTextContent('Elegível');
      expect(row).not.toHaveTextContent('Presente');
      expect(controls(row)).toEqual([]);
      expect(screen.queryAllByRole('button', { name: /^Confirmar presença/ })).toHaveLength(0);
      expect(screen.getByRole('note')).toHaveTextContent(NOTE);
      expect(filterRadio(/^Presentes \(0\)$/)).toBeInTheDocument();
      await waitFor(() => {
        expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
      });

      expect(helenaExamStored()).toBe(false);
      expect(db.answers.some((answer) => answer.exam_id === HELENA_EXAM)).toBe(false);
      expect(eventStatus(HERE)).toBe('CLOSED');

      await settle(queryClient);
      expect(reads.students).toBeGreaterThan(before.students);
      expect(reads.exams).toBeGreaterThan(before.exams);
      // After the reloads the row is the same, and the focus stays on the title.
      expect(controls(rowOf('Helena Prado'))).toEqual([]);
      expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
    });

    it('rn020 keyboard: Tab reaches "Remover presença", Enter opens with the focus on "Cancelar", Tab and Enter remove, and the focus lands on the title', async () => {
      const { user } = await openExamDay();
      const link = within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA });
      act(() => {
        link.focus();
      });
      await user.tab();
      expect(
        within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
      ).toHaveFocus();

      await user.keyboard('{Enter}');
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      await waitFor(() => {
        expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
      });
      const confirm = await confirmButton(dialog);
      await user.tab();
      expect(confirm).toHaveFocus();

      await user.keyboard('{Enter}');
      await dialogGone();
      await waitFor(() => {
        expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
      });
    });

    it.each([390, 320])(
      'rn020 at %i px: the card has both actions on a line that wraps, the dialog is full screen, and the removal leaves the card with no action',
      async (width) => {
        setViewportWidth(width);
        const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
        await screen.findByRole('list', { name: LIST });
        const card = cardOf('Helena Prado');
        expect(controls(card)).toEqual([OPEN_HELENA, REMOVE_HELENA]);
        const trigger = within(card).getByRole('button', { name: REMOVE_HELENA });
        expect(trigger.parentElement?.style.getPropertyValue('--group-wrap')).toBe('wrap');

        await user.click(trigger);
        const dialog = await screen.findByRole('dialog', { name: TITLE });
        expect(dialog).toHaveAttribute('data-full-screen', 'true');
        await user.click(await confirmButton(dialog));
        await dialogGone();

        expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
        expect(controls(cardOf('Helena Prado'))).toEqual([]);
        await waitFor(() => {
          expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
        });
      },
    );

    it('rn020 the event reopened while the dialog is open: the removal goes, with the question of the opening', async () => {
      const { user, dialog, queryClient } = await openRemoval();
      const confirm = await confirmButton(dialog);
      setEventStatus(HERE, 'OPEN');
      await user.click(confirm);
      await dialogGone();

      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      expect(helenaExamStored()).toBe(false);
      await settle(queryClient);
      expect(document.activeElement, `o foco está em ${describeFocus()}`).not.toBe(document.body);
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
        focus: () => within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }),
      },
      {
        what: '404 "Exame não encontrado"',
        change: () => {
          db.exams = db.exams.filter((exam) => exam.id !== HELENA_EXAM);
        },
        message: 'Exame não encontrado',
        // The row of the closed event has no action left (RN016).
        focus: title,
      },
    ])(
      'rn020 $what: the message, only "Fechar" with the focus, and the lists reload',
      async ({ change, message, focus }) => {
        const reads = recordListReads();
        const { user, dialog, queryClient } = await openRemoval();
        const confirm = await confirmButton(dialog);
        change();
        const before = { ...reads };
        await user.click(confirm);

        const alert = await within(dialog).findByRole('alert');
        expect(alert).toHaveTextContent(FAILURE);
        expect(alert).toHaveTextContent(message);
        expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
        expect(within(dialog).queryByRole('button', { name: 'Cancelar' })).toBeNull();
        await waitFor(() => {
          expect(visibleClose(dialog)).toHaveFocus();
        });

        await settle(queryClient);
        expect(reads.students).toBeGreaterThan(before.students);
        expect(reads.exams).toBeGreaterThan(before.exams);
        expect(reads.events).toBeGreaterThan(before.events);
        expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();

        await user.keyboard('{Enter}');
        await dialogGone();
        await waitFor(() => {
          expect(focus(), `o foco está em ${describeFocus()}`).toHaveFocus();
        });
        expect(screen.queryByText(NOTICE)).toBeNull();
        expect(eventStatus(HERE)).toBe('CLOSED');
      },
    );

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
        await waitFor(() => {
          expect(confirm).toBeEnabled();
        });
        expect(confirm).toHaveFocus();
        expect(helenaExamStored()).toBe(true);

        await user.click(confirm);
        await dialogGone();
        expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
        expect(helenaExamStored()).toBe(false);
        expect(eventStatus(HERE)).toBe('CLOSED');
      },
    );
  });
});
