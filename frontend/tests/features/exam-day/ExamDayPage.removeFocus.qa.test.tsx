/**
 * "Remover presença" on the exam day (§ 6.3, § 6.7, RN020, #199): what the qa-frontend checked
 * beyond `ExamDayPage.removeOutdated.test.tsx` in the fixes of the focus after the dialog and of
 * the sheet that already shows the change.
 *
 * - "Fechar" before the reload is over, with the lists answering one at a time, in any order: the
 *   focus is never on the page between two answers, and ends on "Abrir exame". With an older
 *   API's 400 "Evento encerrado" (#210), the closed event keeps "Remover presença", which keeps
 *   the focus.
 * - The reload started again while it runs (another reason to reload): the focus still follows.
 * - The examiner moves the focus within the row, to another row or to the list region meanwhile:
 *   it stays there.
 * - The stale "Remover presença" opened again during the reload: the sheet shows the exam
 *   decided, and the focus ends on "Abrir exame" all the same.
 * - The sheet that already shows the change, closed with `Esc` or the X: no `DELETE`, the focus
 *   on the row's action; Tab stays between the X and "Fechar"; a 404 with the "Presentes" filter
 *   takes the row away at once and the focus to the title.
 * - The sheet already cached by the exam screen (in progress) and decided meanwhile: the opening
 *   reads it again and goes straight to "Exame já decidido".
 * - At 390 px and 320 px (cards): the shortcut, "Fechar" before the reload, and the focus on the
 *   card's "Abrir exame"; the link keeps the focus when the button goes away.
 */
import { focusManager, type QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { queryKeys } from '../../../src/api/queries';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import { decideInProgress, dialogGone, gate } from '../events/helpers';

const OPEN = MOCK_EVENT_IDS.open;
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const TITLE = 'Remover presença';
const EVENTS_URL = `${TEST_API_URL}/events`;
const STUDENTS_URL = `${TEST_API_URL}/students`;
const OPEN_EXAMS_URL = `${EVENTS_URL}/${OPEN}/exams`;
const HELENA_URL = `${OPEN_EXAMS_URL}/${HELENA}`;
const REMOVE_HELENA = 'Remover presença de Helena Prado';
const OPEN_HELENA = 'Abrir exame de Helena Prado';

type ListName = 'students' | 'exams' | 'events';

let db: MockDb;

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

async function settle(queryClient: QueryClient) {
  await waitFor(() => {
    expect(queryClient.isFetching() + queryClient.isMutating()).toBe(0);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function tick() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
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

/** Each list waits for its own gate. */
function gatedListReads() {
  const gates = { students: gate(), exams: gate(), events: gate() };
  const held = (name: ListName) => async () => {
    await gates[name].wait;
    return undefined;
  };
  server.use(
    http.get(STUDENTS_URL, held('students')),
    http.get(OPEN_EXAMS_URL, held('exams')),
    http.get(EVENTS_URL, held('events')),
  );
  return gates;
}

function fetchingOf(queryClient: QueryClient, name: ListName): number {
  if (name === 'students') return queryClient.isFetching({ queryKey: queryKeys.allStudents });
  if (name === 'exams') {
    return queryClient.isFetching({ queryKey: queryKeys.eventExams(OPEN), exact: true });
  }
  return queryClient.isFetching({ queryKey: queryKeys.events, exact: true });
}

async function openExamDay() {
  const rendered = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: LIST });
  return rendered;
}

/**
 * Opens Helena's confirmation, changes the situation, sends the removal (refused), and closes
 * with "Fechar" while the lists, held, are still being read.
 */
async function closeRefusalBeforeReload(change: () => void) {
  const rendered = await openExamDay();
  await rendered.user.click(
    within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
  );
  const dialog = await screen.findByRole('dialog', { name: TITLE });
  const confirm = await within(dialog).findByRole('button', { name: TITLE });
  change();
  const gates = gatedListReads();
  await rendered.user.click(confirm);
  await within(dialog).findByRole('alert');
  await waitFor(() => {
    expect(visibleClose(dialog)).toHaveFocus();
  });
  await rendered.user.keyboard('{Enter}');
  await dialogGone();
  expect(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA })).toHaveFocus();
  return { ...rendered, gates };
}

function closeOpenEvent() {
  db.events = db.events.map((event) =>
    event.id === OPEN ? { ...event, status: 'CLOSED' as const } : event,
  );
}

describe('exam day, "Remover presença": the focus after the dialog and the sheet shortcut, qa (§ 6.3, § 6.7, RN020, #199)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
    setViewportWidth(1280);
  });

  describe('"Fechar" before the reload, the lists answering one at a time', () => {
    const orders: { what: string; change: () => void; order: ListName[] }[] = [
      {
        what: 'decided',
        change: () => {
          decideInProgress(db);
        },
        order: ['exams', 'students', 'events'],
      },
      {
        what: 'decided',
        change: () => {
          decideInProgress(db);
        },
        order: ['students', 'events', 'exams'],
      },
      {
        what: 'decided',
        change: () => {
          decideInProgress(db);
        },
        order: ['events', 'exams', 'students'],
      },
      // Before #210 a closed event refused the removal too, with these orders; now it takes it.
      {
        what: 'decided',
        change: () => {
          decideInProgress(db);
        },
        order: ['events', 'students', 'exams'],
      },
    ];
    it.each(orders)(
      'rn020 $what, answers in the order $order: the focus is never on the page, and ends on "Abrir exame"',
      async ({ change, order }) => {
        const { queryClient, gates } = await closeRefusalBeforeReload(change);
        for (const name of order) {
          gates[name].release();
          await waitFor(() => {
            expect(fetchingOf(queryClient, name)).toBe(0);
          });
          await tick();
          expect(focusIsOnPage(), `depois de "${name}": o foco está em ${describeFocus()}`).toBe(
            false,
          );
        }
        await settle(queryClient);
        expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();
        expect(
          within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }),
          `o foco está em ${describeFocus()}`,
        ).toHaveFocus();
      },
    );

    it.each<{ order: ListName[] }>([
      { order: ['events', 'students', 'exams'] },
      { order: ['exams', 'students', 'events'] },
    ])(
      'rn020 an older API\'s 400 "Evento encerrado" (during the deploy), answers in the order $order: the closed event keeps "Remover presença", and the focus stays on it (#210)',
      async ({ order }) => {
        const { queryClient, gates } = await closeRefusalBeforeReload(() => {
          closeOpenEvent();
          server.use(
            http.delete(
              HELENA_URL,
              () => HttpResponse.json({ message: 'Evento encerrado' }, { status: 400 }),
              { once: true },
            ),
          );
        });
        const button = within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA });
        for (const name of order) {
          gates[name].release();
          await waitFor(() => {
            expect(fetchingOf(queryClient, name)).toBe(0);
          });
          await tick();
          expect(focusIsOnPage(), `depois de "${name}": o foco está em ${describeFocus()}`).toBe(
            false,
          );
        }
        await settle(queryClient);
        expect(screen.getByRole('note')).toHaveTextContent('Evento encerrado');
        expect(
          within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
          'o mesmo botão continua na linha',
        ).toBe(button);
        expect(button, `o foco está em ${describeFocus()}`).toHaveFocus();
      },
    );

    it('rn020 the reload started again while it runs: the focus still follows to "Abrir exame"', async () => {
      const { queryClient, gates } = await closeRefusalBeforeReload(() => {
        decideInProgress(db);
      });
      // Another reason to reload (the window got the focus back) restarts the reads in flight.
      await act(async () => {
        void queryClient.invalidateQueries();
        await Promise.resolve();
      });
      gates.exams.release();
      await waitFor(() => {
        expect(fetchingOf(queryClient, 'exams')).toBe(0);
      });
      await tick();
      expect(focusIsOnPage(), `o foco está em ${describeFocus()}`).toBe(false);
      // A second restart after the button is already gone.
      await act(async () => {
        void queryClient.invalidateQueries();
        await Promise.resolve();
      });
      gates.students.release();
      gates.events.release();
      await settle(queryClient);
      expect(
        within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }),
        `o foco está em ${describeFocus()}`,
      ).toHaveFocus();
    });
  });

  describe('the examiner moves the focus during the reload', () => {
    it('rn020 Shift+Tab to the row\'s "Abrir exame": it stays there', async () => {
      const { user, queryClient, gates } = await closeRefusalBeforeReload(() => {
        decideInProgress(db);
      });
      await user.tab({ shift: true });
      const link = within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA });
      expect(link).toHaveFocus();
      gates.exams.release();
      gates.students.release();
      gates.events.release();
      await settle(queryClient);
      expect(link, `o foco está em ${describeFocus()}`).toHaveFocus();
    });

    it('rn020 another row\'s "Confirmar presença": it stays there', async () => {
      const { queryClient, gates } = await closeRefusalBeforeReload(() => {
        decideInProgress(db);
      });
      const other = screen
        .getAllByRole('button', { name: /^Confirmar presença de / })
        .find(
          (button) => button.getAttribute('aria-label') !== 'Confirmar presença de Helena Prado',
        )!;
      act(() => {
        other.focus();
      });
      gates.exams.release();
      gates.students.release();
      gates.events.release();
      await settle(queryClient);
      expect(other, `o foco está em ${describeFocus()}`).toHaveFocus();
    });

    it('rn020 the list region (keyboard scroll of the table): it stays there', async () => {
      const { queryClient, gates } = await closeRefusalBeforeReload(() => {
        decideInProgress(db);
      });
      const region = screen.getByRole('region', { name: 'Lista de alunos do evento' });
      act(() => {
        region.focus();
      });
      gates.exams.release();
      gates.students.release();
      gates.events.release();
      await settle(queryClient);
      expect(region, `o foco está em ${describeFocus()}`).toHaveFocus();
    });

    it('rn020 the stale "Remover presença" opened again: the sheet shows the exam decided, no DELETE, and the focus ends on "Abrir exame"', async () => {
      const { user, queryClient, gates } = await closeRefusalBeforeReload(() => {
        decideInProgress(db);
      });
      const deletes = countDeletes();
      await user.keyboard('{Enter}');
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Exame já decidido');
      expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
      await waitFor(() => {
        expect(visibleClose(dialog)).toHaveFocus();
      });
      await user.keyboard('{Enter}');
      await dialogGone();
      gates.exams.release();
      gates.students.release();
      gates.events.release();
      await settle(queryClient);
      expect(
        within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }),
        `o foco está em ${describeFocus()}`,
      ).toHaveFocus();
      expect(deletes.count).toBe(0);
    });
  });

  describe('the sheet that already shows the change', () => {
    it.each(['Esc', 'X'] as const)(
      'rn020 decided, closed with %s before the reload: no DELETE, and the focus ends on "Abrir exame"',
      async (how) => {
        const deletes = countDeletes();
        const { user, queryClient } = await openExamDay();
        decideInProgress(db);
        const gates = gatedListReads();
        await user.click(
          within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
        );
        const dialog = await screen.findByRole('dialog', { name: TITLE });
        await within(dialog).findByRole('alert');
        await waitFor(() => {
          expect(visibleClose(dialog)).toHaveFocus();
        });
        if (how === 'Esc') await user.keyboard('{Escape}');
        else await user.click(closeX(dialog)!);
        await dialogGone();
        gates.events.release();
        gates.students.release();
        gates.exams.release();
        await settle(queryClient);
        expect(
          within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }),
          `o foco está em ${describeFocus()}`,
        ).toHaveFocus();
        expect(deletes.count).toBe(0);
      },
    );

    it('rn020 the sheet cached by the exam screen (in progress), decided meanwhile: the opening reads it again and goes straight to "Exame já decidido"', async () => {
      const deletes = countDeletes();
      const { user, router, queryClient } = await openExamDay();
      await user.click(within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }));
      await screen.findByRole('heading', { level: 1, name: /Helena Prado/ });
      await settle(queryClient);
      expect(
        queryClient.getQueryData<{ exam: { status: string } }>(queryKeys.examSheet(OPEN, HELENA))
          ?.exam.status,
      ).toBe('IN_PROGRESS');
      await act(async () => {
        await router.navigate(ROUTE);
      });
      await screen.findByRole('table', { name: LIST });
      decideInProgress(db);
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Exame já decidido');
      expect(dialog).not.toHaveTextContent('Remover a presença de');
      expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
      expect(deletes.count).toBe(0);
    });
    it('rn020 decided: Tab and Shift+Tab stay between the X and "Fechar", with no hidden "Remover presença"', async () => {
      const { user } = await openExamDay();
      decideInProgress(db);
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      await within(dialog).findByRole('alert');
      const close = visibleClose(dialog)!;
      await waitFor(() => {
        expect(close).toHaveFocus();
      });
      const reached = new Set<Element | null>();
      for (let i = 0; i < 4; i += 1) {
        await user.tab();
        reached.add(document.activeElement);
      }
      for (let i = 0; i < 4; i += 1) {
        await user.tab({ shift: true });
        reached.add(document.activeElement);
      }
      expect([...reached].every((element) => element !== null && dialog.contains(element))).toBe(
        true,
      );
      expect(new Set([...reached])).toEqual(new Set([close, closeX(dialog)]));
    });

    it('rn020 a 404 with the "Presentes" filter: the row leaves at once, no DELETE, and "Fechar" takes the focus to the title', async () => {
      const deletes = countDeletes();
      const { user, queryClient } = await openExamDay();
      await user.click(
        within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' })).getByRole('radio', {
          name: /^Presentes/,
        }),
      );
      db.exams = db.exams.filter((exam) => !(exam.event_id === OPEN && exam.student_id === HELENA));
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Exame não encontrado');
      expect(screen.getByText('Nenhum aluno encontrado.')).toBeInTheDocument();
      await settle(queryClient);
      await user.keyboard('{Enter}');
      await dialogGone();
      await waitFor(() => {
        expect(screen.getByRole('heading', { level: 1, name: 'Dia do exame' })).toHaveFocus();
      });
      expect(deletes.count).toBe(0);
    });
  });

  describe.each([390, 320])('at %i px (cards)', (width) => {
    it('rn020 the shortcut, "Fechar" before the reload: the focus ends on the card\'s "Abrir exame", never on the page', async () => {
      setViewportWidth(width);
      const deletes = countDeletes();
      const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
      await screen.findByRole('list', { name: LIST });
      decideInProgress(db);
      const gates = gatedListReads();
      await user.click(within(cardOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      expect(dialog).toHaveAttribute('data-full-screen', 'true');
      await within(dialog).findByRole('alert');
      await waitFor(() => {
        expect(visibleClose(dialog)).toHaveFocus();
      });
      await user.keyboard('{Enter}');
      await dialogGone();
      expect(
        within(cardOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
      ).toHaveFocus();
      gates.exams.release();
      await waitFor(() => {
        expect(fetchingOf(queryClient, 'exams')).toBe(0);
      });
      await tick();
      expect(focusIsOnPage(), `o foco está em ${describeFocus()}`).toBe(false);
      gates.students.release();
      gates.events.release();
      await settle(queryClient);
      expect(
        within(cardOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA }),
        `o foco está em ${describeFocus()}`,
      ).toHaveFocus();
      expect(deletes.count).toBe(0);
    });

    it('rn020 a focus on the card\'s "Abrir exame" stays on the same link when a reload takes "Remover presença" away', async () => {
      setViewportWidth(width);
      const { queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
      await screen.findByRole('list', { name: LIST });
      const link = within(cardOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA });
      act(() => {
        link.focus();
      });
      decideInProgress(db);
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      await settle(queryClient);
      expect(
        within(cardOf('Helena Prado')).queryByRole('button', { name: REMOVE_HELENA }),
      ).toBeNull();
      expect(within(cardOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA })).toBe(link);
      expect(link, `o foco está em ${describeFocus()}`).toHaveFocus();
    });
  });
});
