/**
 * "Remover presença" on the exam day (§ 6.3, RN020, #199): cases the qa-frontend checked beyond
 * `ExamDayPage.remove.test.tsx`.
 *
 * - A student present only by `exam_in_progress` (the event's exams list, eventually consistent,
 *   does not bring the exam yet): the button shows, the removal goes, and the row stays back to
 *   "Confirmar presença" over the stale reloads.
 * - A double click on the "Remover presença" of the dialog sends one `DELETE`.
 * - The network drops on the `DELETE`: the message, and "Remover presença" for a new try.
 * - The exam was removed by someone else before the opening: the sheet read gets 404 "Exame não
 *   encontrado", and the dialog goes straight to it, with no question and no `DELETE` (only
 *   "Fechar"; the row back to "Confirmar presença"; decision of the master, #199).
 * - That 404 with the "Presentes" filter: the row leaves at once, and the focus goes to the title.
 */
import { focusManager, type QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExamView } from '../../../src/api/types';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { dialogGone } from '../events/helpers';

const OPEN = MOCK_EVENT_IDS.open;
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';
const HELENA_EXAM = `6f2c8d1e-4b3a-4c5d-9e6f-${OPEN.slice(-2)}${HELENA.slice(-10)}`;
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const TITLE = 'Remover presença';
const OPEN_EXAMS_URL = `${TEST_API_URL}/events/${OPEN}/exams`;
const HELENA_URL = `${OPEN_EXAMS_URL}/${HELENA}`;
const REMOVE_HELENA = 'Remover presença de Helena Prado';
const CONFIRM_HELENA = 'Confirmar presença de Helena Prado';
const OPEN_HELENA = 'Abrir exame de Helena Prado';
const AFTER = 'O aluno volta a poder ter a presença confirmada.';
const QUESTION_UNREAD = `Remover a presença de Helena Prado? O exame e as marcações feitas serão apagados. ${AFTER}`;
const NOTICE = 'Presença de Helena Prado removida.';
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

async function openExamDay() {
  const rendered = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: LIST });
  return rendered;
}

/** Opens the confirmation of Helena's row and waits for its "Remover presença". */
async function openRemoval() {
  const rendered = await openExamDay();
  await rendered.user.click(
    within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
  );
  const dialog = await screen.findByRole('dialog', { name: TITLE });
  const confirm = await within(dialog).findByRole('button', { name: TITLE });
  return { ...rendered, dialog, confirm };
}

describe('exam day, "Remover presença": qa (§ 6.3, RN020, #199)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  it('rn020 present only by exam_in_progress (the exams list does not bring it yet): the removal goes and the row stays free', async () => {
    // Every read of the event's exams comes without Helena's exam (eventually consistent).
    server.use(http.get(OPEN_EXAMS_URL, () => HttpResponse.json([] as ExamView[])));
    const rendered = await openExamDay();
    expect(controls(rowOf('Helena Prado'))).toEqual([OPEN_HELENA, REMOVE_HELENA]);

    await rendered.user.click(
      within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
    );
    const dialog = await screen.findByRole('dialog', { name: TITLE });
    const confirm = await within(dialog).findByRole('button', { name: TITLE });
    expect(dialog).toHaveTextContent('O exame e as 3 marcações serão apagados.');
    await rendered.user.click(confirm);
    await dialogGone();
    await settle(rendered.queryClient);

    expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
    expect(controls(rowOf('Helena Prado'))).toEqual([CONFIRM_HELENA]);
    expect(db.exams.some((exam) => exam.id === HELENA_EXAM)).toBe(false);
  });

  it('rn020 a double click on the "Remover presença" of the dialog sends one DELETE', async () => {
    let deletes = 0;
    server.use(
      http.delete(HELENA_URL, () => {
        deletes += 1;
        return undefined;
      }),
    );
    const { user, confirm, queryClient } = await openRemoval();
    await user.dblClick(confirm);
    await dialogGone();
    await settle(queryClient);
    expect(deletes).toBe(1);
    expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
  });

  it('rn020 the network drops on the DELETE: the message, and "Remover presença" for a new try', async () => {
    server.use(http.delete(HELENA_URL, () => HttpResponse.error(), { once: true }));
    const { user, dialog, confirm } = await openRemoval();
    await user.click(confirm);

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(FAILURE);
    expect(alert).toHaveTextContent(
      'Não foi possível falar com o servidor. Verifique a conexão e tente de novo.',
    );
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeEnabled();
    await waitFor(() => {
      expect(confirm).toBeEnabled();
    });

    await user.click(confirm);
    await dialogGone();
    expect(screen.getByRole('status')).toHaveTextContent(NOTICE);
  });

  it('rn020 removed elsewhere before the opening: the sheet 404 goes straight to "Exame não encontrado" and only "Fechar", with no DELETE', async () => {
    let deletes = 0;
    server.use(
      http.delete(HELENA_URL, () => {
        deletes += 1;
        return undefined;
      }),
    );
    const rendered = await openExamDay();
    // Another examiner removed it; this screen still shows Helena present.
    db.exams = db.exams.filter((exam) => exam.id !== HELENA_EXAM);
    await rendered.user.click(
      within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
    );
    const dialog = await screen.findByRole('dialog', { name: TITLE });
    const alert = await within(dialog).findByRole('alert');
    // Decision of the master (#199): the sheet already says it; no question to answer.
    expect(dialog).not.toHaveTextContent(QUESTION_UNREAD);
    expect(deletes).toBe(0);
    expect(alert).toHaveTextContent(FAILURE);
    expect(alert).toHaveTextContent('Exame não encontrado');
    expect(within(dialog).queryByRole('button', { name: TITLE })).toBeNull();
    await waitFor(() => {
      expect(visibleClose(dialog)).toHaveFocus();
    });
    await settle(rendered.queryClient);

    await rendered.user.keyboard('{Enter}');
    await dialogGone();
    const confirmAttendance = within(rowOf('Helena Prado')).getByRole('button', {
      name: CONFIRM_HELENA,
    });
    await waitFor(() => {
      expect(confirmAttendance).toHaveFocus();
    });
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(deletes).toBe(0);
  });

  it('rn020 the 404 "Exame não encontrado" with the "Presentes" filter: the row leaves, and the focus goes to the title', async () => {
    const rendered = await openExamDay();
    await rendered.user.click(
      within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' })).getByRole('radio', {
        name: /^Presentes/,
      }),
    );
    await rendered.user.click(
      within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
    );
    const dialog = await screen.findByRole('dialog', { name: TITLE });
    const confirm = await within(dialog).findByRole('button', { name: TITLE });
    db.exams = db.exams.filter((exam) => exam.id !== HELENA_EXAM);
    await rendered.user.click(confirm);
    await within(dialog).findByRole('alert');
    // The exam is forgotten at once: the row leaves "Presentes" under the dialog.
    expect(screen.getByText('Nenhum aluno encontrado.')).toBeInTheDocument();

    await rendered.user.keyboard('{Enter}');
    await dialogGone();
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Dia do exame' })).toHaveFocus();
    });
  });
});
