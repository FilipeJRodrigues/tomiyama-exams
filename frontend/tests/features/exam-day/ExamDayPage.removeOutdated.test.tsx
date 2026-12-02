/**
 * "Remover presença" on the exam day (§ 6.3, § 6.7, RN020, #199): the situation that changed
 * before the examiner could act, and the focus after the dialog.
 *
 * - The sheet read at the opening already shows the change (decision of the master, #199): the
 *   exam decided ("Exame já decidido") or a 404 ("Exame não encontrado"). The dialog goes straight
 *   to the refusal, in the same alert as the API's: no question, only "Fechar" with the focus (the
 *   "Cancelar" of the loading, the same element), the lists reload, and no `DELETE` goes.
 * - "Fechar" before the reload is over: the focus follows to what the row has after it, never to
 *   the page; a focus the examiner moved elsewhere meanwhile stays.
 * - A focus on "Abrir exame" stays on the same link when a reload takes "Remover presença" away.
 */
import { focusManager, type QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { decideInProgress, dialogGone, gate } from '../events/helpers';

const OPEN = MOCK_EVENT_IDS.open;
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
const FAILURE = 'Não foi possível remover a presença';

let db: MockDb;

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

/** The visible "Fechar" (the X of the title is also named "Fechar"). */
function visibleClose(dialog: HTMLElement): HTMLElement | undefined {
  return within(dialog)
    .queryAllByRole('button', { name: 'Fechar' })
    .find((button) => button.textContent.trim() === 'Fechar');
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

/** Counts the `DELETE` of Helena's exam (the mock still answers it). */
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

/** The reads of the three lists wait for `release()`. */
function slowListReads() {
  const reload = gate();
  const slow = async () => {
    await reload.wait;
    return undefined;
  };
  server.use(
    http.get(STUDENTS_URL, slow),
    http.get(OPEN_EXAMS_URL, slow),
    http.get(EVENTS_URL, slow),
  );
  return reload;
}

async function openExamDay() {
  const rendered = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: LIST });
  return rendered;
}

/** What has the focus, for the failure message. */
function describeFocus(): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'body (foco perdido)';
  return `${active.tagName.toLowerCase()} "${active.getAttribute('aria-label') ?? active.textContent}"`;
}

describe('exam day, "Remover presença": the situation changed before the examiner acted (§ 6.3, § 6.7, RN020, #199)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('the sheet read at the opening already shows the change', () => {
    it.each([
      {
        what: 'the exam decided',
        change: () => {
          decideInProgress(db);
        },
        message: 'Exame já decidido',
        // The row keeps "Abrir exame" of the decided exam.
        after: [OPEN_HELENA],
        focus: { role: 'link', name: OPEN_HELENA },
      },
      {
        what: 'a 404 (removed elsewhere)',
        change: () => {
          db.exams = db.exams.filter((exam) => exam.id !== HELENA_EXAM);
        },
        message: 'Exame não encontrado',
        // The exam is forgotten at once: the row is back to before the attendance.
        after: [CONFIRM_HELENA],
        focus: { role: 'button', name: CONFIRM_HELENA },
      },
    ])(
      'rn020 $what: "$message" in the alert, only "Fechar" with the focus, the lists reload, and no DELETE',
      async ({ change, message, after, focus }) => {
        const deletes = countDeletes();
        const reads = recordListReads();
        const sheet = gate();
        server.use(
          http.get(HELENA_URL, async () => {
            await sheet.wait;
            return undefined;
          }),
        );
        const { user, queryClient } = await openExamDay();
        // Another examiner changed it; this screen still shows the exam in progress.
        change();
        await user.click(
          within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
        );
        const dialog = await screen.findByRole('dialog', { name: TITLE });
        const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
        await waitFor(() => {
          expect(cancel).toHaveFocus();
        });
        const before = { ...reads };

        sheet.release();
        const alert = await within(dialog).findByRole('alert');
        expect(alert).toHaveTextContent(FAILURE);
        expect(alert).toHaveTextContent(message);
        expect(dialog).not.toHaveTextContent('Remover a presença de');
        expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
        expect(within(dialog).queryByRole('button', { name: 'Cancelar' })).toBeNull();
        // "Cancelar" turned into "Fechar": the same button, still with the focus.
        expect(visibleClose(dialog)).toBe(cancel);
        expect(cancel).toHaveFocus();

        await settle(queryClient);
        expect(reads.students).toBeGreaterThan(before.students);
        expect(reads.exams).toBeGreaterThan(before.exams);
        expect(reads.events).toBeGreaterThan(before.events);
        expect(controls(rowOf('Helena Prado'))).toEqual(after);
        // The dialog did not change while the lists reloaded.
        expect(within(dialog).getByRole('alert')).toHaveTextContent(message);
        expect(cancel).toHaveFocus();

        await user.keyboard('{Enter}');
        await dialogGone();
        await waitFor(() => {
          expect(
            within(rowOf('Helena Prado')).getByRole(focus.role, { name: focus.name }),
          ).toHaveFocus();
        });
        expect(deletes.count, 'nenhuma remoção é enviada').toBe(0);
      },
    );

    it('rn020 the exam decided, and "Fechar" before the reload is over: the focus follows to "Abrir exame"', async () => {
      const deletes = countDeletes();
      const { user, queryClient } = await openExamDay();
      decideInProgress(db);
      const reload = slowListReads();
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      await within(dialog).findByRole('alert');
      await waitFor(() => {
        expect(visibleClose(dialog)).toHaveFocus();
      });

      await user.keyboard('{Enter}');
      await dialogGone();
      // The row as the screen still shows it.
      expect(
        within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
      ).toHaveFocus();

      reload.release();
      await settle(queryClient);
      expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();
      const link = within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA });
      expect(link, `o foco está em ${describeFocus()}`).toHaveFocus();
      expect(deletes.count).toBe(0);
    });
  });

  describe('"Fechar" of a refusal before the reload is over', () => {
    it('rn020 a focus the examiner moved elsewhere meanwhile stays there', async () => {
      const { user, queryClient } = await openExamDay();
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      const confirm = await within(dialog).findByRole('button', { name: TITLE });
      decideInProgress(db);
      const reload = slowListReads();
      await user.click(confirm);
      await within(dialog).findByRole('alert');
      await waitFor(() => {
        expect(visibleClose(dialog)).toHaveFocus();
      });
      await user.keyboard('{Enter}');
      await dialogGone();

      // The examiner goes to the search while the lists still reload.
      const search = screen.getByRole('searchbox', { name: 'Buscar por nome' });
      await user.click(search);
      expect(search).toHaveFocus();

      reload.release();
      await settle(queryClient);
      expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();
      expect(search, `o foco está em ${describeFocus()}`).toHaveFocus();
    });
  });

  it('rn020 a focus on "Abrir exame" stays on the same link when a reload takes "Remover presença" away', async () => {
    const { queryClient } = await openExamDay();
    const link = within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA });
    expect(controls(rowOf('Helena Prado'))).toEqual([OPEN_HELENA, REMOVE_HELENA]);
    act(() => {
      link.focus();
    });

    // The sensei decided the exam elsewhere; the lists reload (the window got the focus back).
    decideInProgress(db);
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await settle(queryClient);

    expect(controls(rowOf('Helena Prado'))).toEqual([OPEN_HELENA]);
    expect(within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA })).toBe(link);
    expect(link, `o foco está em ${describeFocus()}`).toHaveFocus();
  });
});
