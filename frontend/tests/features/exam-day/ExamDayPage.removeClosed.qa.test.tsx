/**
 * "Remover presença" in a closed event, qa (§ 6.3, § 6.7, RN020, RN008a, RN016, #210): what the
 * tests of the frontend left out.
 *
 * - The last sentence of the question follows the event as the screen showed it at the opening,
 *   also when the events list reloads with the other status while the dialog is open; after the
 *   204 the row follows the event as the screen shows it then.
 * - The 204 with the "Presentes" filter and with the search; one `DELETE` for a double click;
 *   stale reloads (the exam and `exam_in_progress` of a read before the removal) never bring
 *   the row back.
 * - The refusal that still takes the button away in a closed event (decided by the sensei,
 *   RN008a): the sheet that already shows it, and "Fechar" before the reload on the cards.
 * - After the removal: "Reabrir evento" brings "Confirmar presença", a new attendance gets a new
 *   exam with its own "Remover presença", whose question is the open event's; closing again
 *   counts no exam in progress; the student freed there gets "Confirmar presença" in another open
 *   event, with no page reload (RN005).
 */
import type { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { queryKeys } from '../../../src/api/queries';
import type { ExamView, StudentView } from '../../../src/api/types';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import { decideInProgress, dialogGone, gate } from '../events/helpers';

const HERE = MOCK_EVENT_IDS.open;
const HERE_NAME = 'Exame novembro/2026';
/** An open event added by one test, after the closed one. */
const NEXT = '5e1b7c2a-3d4f-4a6b-8c9d-0e1f2a3b4c03';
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
const CONFIRM_HELENA = 'Confirmar presença de Helena Prado';
const CLOSED_SENTENCE = 'O aluno fica livre para ter a presença confirmada em outro evento.';
const OPEN_SENTENCE = 'O aluno volta a poder ter a presença confirmada.';
const NOTICE = 'Presença de Helena Prado removida.';

let db: MockDb;

function setEventStatus(status: 'OPEN' | 'CLOSED') {
  db.events = db.events.map((event) => (event.id === HERE ? { ...event, status } : event));
}

function helenaExamStored(): boolean {
  return db.exams.some((exam) => exam.id === HELENA_EXAM);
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
  if (!active.isConnected) return 'elemento fora da tela (foco perdido)';
  return `${active.tagName.toLowerCase()} "${active.getAttribute('aria-label') ?? active.textContent}"`;
}

function focusIsOnPage(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

async function settle(queryClient: QueryClient) {
  await waitFor(() => {
    expect(queryClient.isFetching() + queryClient.isMutating()).toBe(0);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function countDeletes() {
  const deletes = { count: 0 };
  server.use(
    http.delete(HELENA_URL, () => {
      deletes.count += 1;
      return undefined;
    }),
  );
  return deletes;
}

async function openExamDay(route = ROUTE) {
  const rendered = await renderApp({ route, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: LIST });
  return rendered;
}

async function openRemoval() {
  const rendered = await openExamDay();
  await rendered.user.click(
    within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
  );
  const dialog = await screen.findByRole('dialog', { name: TITLE });
  const confirm = await within(dialog).findByRole('button', { name: TITLE });
  return { ...rendered, dialog, confirm };
}

/** The events list read again, as the window getting the focus back does. */
async function reloadEvents(queryClient: QueryClient) {
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.events, exact: true });
  });
}

describe('exam day, "Remover presença" in a closed event, qa (§ 6.3, § 6.7, RN020, #210)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    setEventStatus('CLOSED');
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    setViewportWidth(1280);
  });

  describe('the question follows the event of the opening', () => {
    it('rn020 closed at the opening, reloaded as reopened while the dialog is open: the closed sentence stays; after the 204 the row has "Confirmar presença", with the focus', async () => {
      const { user, dialog, confirm, queryClient } = await openRemoval();
      expect(dialog).toHaveTextContent(CLOSED_SENTENCE);

      setEventStatus('OPEN');
      await reloadEvents(queryClient);
      await waitFor(() => {
        expect(screen.queryByRole('note')).not.toBeInTheDocument();
      });
      expect(dialog).toHaveTextContent(CLOSED_SENTENCE);
      expect(dialog).not.toHaveTextContent(OPEN_SENTENCE);

      await user.click(confirm);
      await dialogGone();
      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      const confirmHere = within(rowOf('Helena Prado')).getByRole('button', {
        name: CONFIRM_HELENA,
      });
      await waitFor(() => {
        expect(confirmHere, `o foco está em ${describeFocus()}`).toHaveFocus();
      });
    });

    it('rn020 open at the opening, reloaded as closed while the dialog is open: the open sentence stays; after the 204 the row has no action and the focus goes to the title', async () => {
      setEventStatus('OPEN');
      const { user, dialog, confirm, queryClient } = await openRemoval();
      expect(dialog).toHaveTextContent(OPEN_SENTENCE);

      setEventStatus('CLOSED');
      await reloadEvents(queryClient);
      await screen.findByRole('note');
      expect(dialog).toHaveTextContent(OPEN_SENTENCE);
      expect(dialog).not.toHaveTextContent(CLOSED_SENTENCE);

      await user.click(confirm);
      await dialogGone();
      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      expect(controls(rowOf('Helena Prado'))).toEqual([]);
      await waitFor(() => {
        expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
      });
      await settle(queryClient);
      expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
    });
  });

  describe('the 204', () => {
    it('rn020 with the "Presentes" filter: the row leaves, "Presentes (0)", and the focus goes to the title', async () => {
      const { user, queryClient } = await openExamDay();
      await user.click(filterRadio(/^Presentes/));
      expect(filterRadio(/^Presentes \(1\)$/)).toBeChecked();
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      await user.click(await within(dialog).findByRole('button', { name: TITLE }));
      await dialogGone();

      expect(screen.getByText('Nenhum aluno encontrado.')).toBeVisible();
      expect(filterRadio(/^Presentes \(0\)$/)).toBeChecked();
      await waitFor(() => {
        expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
      });
      await settle(queryClient);
      expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
    });

    it('rn020 with a search: the row stays, with no action, and the focus goes to the title', async () => {
      const { user } = await openExamDay();
      await user.type(screen.getByRole('searchbox', { name: 'Buscar por nome' }), 'helena');
      expect(screen.getAllByRole('rowheader').map((cell) => cell.textContent)).toEqual([
        'Helena Prado',
      ]);
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      await user.click(await within(dialog).findByRole('button', { name: TITLE }));
      await dialogGone();

      expect(controls(rowOf('Helena Prado'))).toEqual([]);
      await waitFor(() => {
        expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
      });
    });

    it('rn020 a double click on the dialog\'s "Remover presença" sends one DELETE', async () => {
      const deletes = countDeletes();
      const { user, confirm, queryClient } = await openRemoval();
      await user.dblClick(confirm);
      await dialogGone();
      await settle(queryClient);
      expect(deletes.count).toBe(1);
      expect(screen.getAllByRole('status')).toHaveLength(1);
      expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('rn020 stale reloads after the 204 (the exam and exam_in_progress of a read before it): the row stays with no action', async () => {
      const { user, confirm, queryClient } = await openRemoval();
      // The lists as they were before the removal: the next reads come back like this.
      const staleExams = queryClient.getQueryData<ExamView[]>(queryKeys.eventExams(HERE))!;
      const staleStudents = queryClient.getQueriesData<StudentView[]>({
        queryKey: ['students'],
      })[0]?.[1];
      if (!staleStudents) throw new Error('sem a lista de alunos em cache');
      expect(staleExams.some((exam) => exam.id === HELENA_EXAM)).toBe(true);
      expect(staleStudents.find((student) => student.id === HELENA)?.exam_in_progress).toEqual(
        expect.objectContaining({ exam_id: HELENA_EXAM, event_id: HERE }),
      );
      const reads = { students: 0, exams: 0 };
      server.use(
        http.get(HERE_EXAMS_URL, () => {
          reads.exams += 1;
          return HttpResponse.json(staleExams);
        }),
        http.get(STUDENTS_URL, () => {
          reads.students += 1;
          return HttpResponse.json(staleStudents);
        }),
      );
      await user.click(confirm);
      await dialogGone();
      await settle(queryClient);
      expect(reads.exams).toBeGreaterThan(0);
      expect(reads.students).toBeGreaterThan(0);
      expect(helenaExamStored()).toBe(false);

      const row = rowOf('Helena Prado');
      expect(controls(row)).toEqual([]);
      expect(row).not.toHaveTextContent('Presente');
      expect(filterRadio(/^Presentes \(0\)$/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();
      expect(title(), `o foco está em ${describeFocus()}`).toHaveFocus();
    });
  });

  describe('the refusals that still take the button away (decided by the sensei, RN008a)', () => {
    it('rn020 the sheet already shows the exam decided at the opening: straight to "Exame já decidido", no DELETE, and "Fechar" takes the focus to "Abrir exame"', async () => {
      const deletes = countDeletes();
      const { user, queryClient } = await openExamDay();
      decideInProgress(db);
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Exame já decidido');
      expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
      expect(dialog).not.toHaveTextContent(CLOSED_SENTENCE);
      await waitFor(() => {
        expect(visibleClose(dialog)).toHaveFocus();
      });
      await settle(queryClient);
      await user.keyboard('{Enter}');
      await dialogGone();
      await waitFor(() => {
        expect(
          within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }),
          `o foco está em ${describeFocus()}`,
        ).toHaveFocus();
      });
      expect(deletes.count).toBe(0);
      expect(screen.getByRole('note')).toHaveTextContent('Evento encerrado');
    });

    it.each([390, 320])(
      'rn020 at %i px, 409 "Exame já decidido" and "Fechar" before the reload: the focus is never on the page, and ends on the card\'s "Abrir exame"',
      async (width) => {
        setViewportWidth(width);
        const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
        await screen.findByRole('list', { name: LIST });
        await user.click(
          within(cardOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
        );
        const dialog = await screen.findByRole('dialog', { name: TITLE });
        const confirm = await within(dialog).findByRole('button', { name: TITLE });
        decideInProgress(db);
        const reload = gate();
        const slow = async () => {
          await reload.wait;
          return undefined;
        };
        server.use(
          http.get(STUDENTS_URL, slow),
          http.get(HERE_EXAMS_URL, slow),
          http.get(EVENTS_URL, slow),
        );
        await user.click(confirm);
        await within(dialog).findByRole('alert');
        await waitFor(() => {
          expect(visibleClose(dialog)).toHaveFocus();
        });
        await user.keyboard('{Enter}');
        await dialogGone();
        expect(
          within(cardOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
        ).toHaveFocus();

        reload.release();
        await settle(queryClient);
        expect(focusIsOnPage(), `o foco está em ${describeFocus()}`).toBe(false);
        expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();
        expect(
          within(cardOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }),
          `o foco está em ${describeFocus()}`,
        ).toHaveFocus();
      },
    );
  });

  describe('after the removal', () => {
    it('rn016 "Reabrir evento" brings "Confirmar presença"; the new attendance is a new exam with its own "Remover presença", whose question is the open event\'s', async () => {
      const { user, confirm, queryClient } = await openRemoval();
      await user.click(confirm);
      await dialogGone();
      await settle(queryClient);
      expect(controls(rowOf('Helena Prado'))).toEqual([]);

      await user.click(screen.getByRole('button', { name: `Reabrir evento ${HERE_NAME}` }));
      const reopen = await screen.findByRole('dialog', { name: 'Reabrir evento' });
      await user.click(within(reopen).getByRole('button', { name: 'Reabrir' }));
      await dialogGone();
      await waitFor(() => {
        expect(screen.queryByRole('note')).not.toBeInTheDocument();
      });
      await user.click(
        await within(rowOf('Helena Prado')).findByRole('button', { name: CONFIRM_HELENA }),
      );
      const removeAgain = await within(rowOf('Helena Prado')).findByRole('button', {
        name: REMOVE_HELENA,
      });
      expect(controls(rowOf('Helena Prado'))).toEqual([OPEN_HELENA, REMOVE_HELENA]);
      const newExam = db.exams.find((exam) => exam.event_id === HERE && exam.student_id === HELENA);
      expect(newExam?.id).toBeDefined();
      expect(newExam?.id).not.toBe(HELENA_EXAM);

      await user.click(removeAgain);
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      await within(dialog).findByRole('button', { name: TITLE });
      expect(dialog).toHaveTextContent(
        `Remover a presença de Helena Prado? O exame será apagado. ${OPEN_SENTENCE}`,
      );
    });

    it('rn016 closing again after the reopening counts no exam in progress', async () => {
      const { user, confirm, queryClient } = await openRemoval();
      await user.click(confirm);
      await dialogGone();
      await settle(queryClient);

      await user.click(screen.getByRole('button', { name: `Reabrir evento ${HERE_NAME}` }));
      const reopen = await screen.findByRole('dialog', { name: 'Reabrir evento' });
      await user.click(within(reopen).getByRole('button', { name: 'Reabrir' }));
      await dialogGone();
      await settle(queryClient);

      await user.click(screen.getByRole('button', { name: `Encerrar evento ${HERE_NAME}` }));
      const close = await screen.findByRole('dialog', { name: 'Encerrar evento' });
      await user.click(await within(close).findByRole('button', { name: 'Encerrar' }));
      await dialogGone();
      expect(await screen.findByRole('note')).toHaveTextContent('Evento encerrado');
      expect(db.events.find((event) => event.id === HERE)?.status).toBe('CLOSED');
    });

    it('rn005 the student freed in the closed event gets "Confirmar presença" in another open event, also with its list in the cache, and the attendance there works', async () => {
      db.events = [
        {
          id: NEXT,
          name: 'Exame dezembro/2026',
          exam_date: '2026-12-05',
          status: 'OPEN',
          created_at: '2026-11-25T12:00:00+00:00',
          updated_at: '2026-11-25T12:00:00+00:00',
        },
        ...db.events,
      ];
      // The other event first: its list goes to the cache with Helena held in the closed one.
      const { user, queryClient } = await openExamDay(`/dia-do-exame?evento=${NEXT}`);
      expect(controls(rowOf('Helena Prado'))).toEqual([
        `Abrir exame de Helena Prado no evento ${HERE_NAME}`,
      ]);

      await user.selectOptions(screen.getByRole('combobox', { name: 'Evento' }), HERE);
      const remove = await waitFor(() =>
        within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
      );
      await user.click(remove);
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      const confirm = await within(dialog).findByRole('button', { name: TITLE });
      expect(dialog).toHaveTextContent(CLOSED_SENTENCE);
      await user.click(confirm);
      await dialogGone();
      await settle(queryClient);

      await user.selectOptions(screen.getByRole('combobox', { name: 'Evento' }), NEXT);
      const confirmThere = await waitFor(() =>
        within(rowOf('Helena Prado')).getByRole('button', { name: CONFIRM_HELENA }),
      );
      await settle(queryClient);
      await user.click(confirmThere);
      await within(rowOf('Helena Prado')).findByRole('link', { name: OPEN_HELENA });
      expect(
        db.exams.filter((exam) => exam.student_id === HELENA && exam.status === 'IN_PROGRESS'),
      ).toEqual([expect.objectContaining({ event_id: NEXT })]);
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});
