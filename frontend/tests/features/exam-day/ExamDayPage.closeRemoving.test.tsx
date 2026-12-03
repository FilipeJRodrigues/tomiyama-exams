/**
 * Exam day (§ 6.3), "Encerrar evento" with exams in progress (§ 6.5, RN016, RN020, #211): the
 * same two steps as the events screen. After the 200, the notice, the event closed (the note, no
 * attendance), the rows of the removed students back to how they were before the attendance
 * ("Elegível", no action in the closed event, no "Remover presença"), also when a reload of the
 * students still brings the exam (eventually consistent), and the focus back on the button. A
 * refusal that says the situation changed reloads the lists of the screen.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApiClient, type ApiClient } from '../../../src/api/client';
import { listStudents } from '../../../src/api/queries';
import { createMockAuth } from '../../../src/auth/mockAuth';
import { createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import {
  ANA,
  CLOSE_ANYWAY,
  CLOSING_FAKE_CLOCK,
  FAILURE,
  FIRST_TITLE,
  HELENA,
  LIST_CHANGED,
  LIST_LABEL,
  NO_PENDING,
  OPEN,
  OPEN_EXAMS_URL,
  OPEN_NAME,
  SECOND_TEXT,
  buttonTexts,
  closingBody,
  decideExamOf,
  examIdOf,
  expectFocusOn,
  holdInProgress,
  listedStudents,
  openFirstStep,
  passActivationDelay,
  recordClosings,
  secondStepWithList,
  toSecondStep,
  visibleClose,
} from '../events/closingHelpers';
import { EVENTS_URL, dialogGone } from '../events/helpers';

const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const STUDENTS_URL = `${TEST_API_URL}/students`;

let db: MockDb;

/** The simulated API as a signed-in examiner, outside the screen. */
async function examinerApi(): Promise<ApiClient> {
  const auth = createMockAuth(null);
  await auth.signIn({ email: 'examiner@example.com', password: 'senha-teste', role: 'examiner' });
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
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

function statusButton(): HTMLElement {
  return screen.getByRole('button', { name: /^(Encerrar|Reabrir) evento Exame novembro\/2026$/ });
}

async function openExamDay() {
  const result = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: LIST });
  return result;
}

describe('exam day, closing with exams in progress removing the attendances (§ 6.3, § 6.5, #211)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn020 the two steps, the POST with the list shown, the notice, and the rows back to "Elegível" with no action', async () => {
    holdInProgress(db, ANA, 0);
    const closings = recordClosings();
    const { user } = await openExamDay();
    expect(controls(rowOf('Ana Souza'))).toEqual([
      'Abrir exame de Ana Souza',
      'Remover presença de Ana Souza',
    ]);
    expect(controls(rowOf('Helena Prado'))).toEqual([
      'Abrir exame de Helena Prado',
      'Remover presença de Helena Prado',
    ]);

    const first = await openFirstStep(user, 2);
    expect(within(first).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    const dialog = await toSecondStep(user, first);
    const confirm = await within(dialog).findByRole('button', {
      name: 'Encerrar e remover 2 presenças',
    });
    expect(dialog).toHaveTextContent(SECOND_TEXT);
    expect(listedStudents(dialog)).toEqual([
      'Ana Souza · nenhuma marcação',
      'Helena Prado · 3 marcações',
    ]);
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    // The buttons of the step take a click once the delay after they appear passed (#211).
    passActivationDelay();
    await user.click(confirm);
    await dialogGone();

    expect(closings.map((request) => request.body)).toEqual([closingBody([ANA, HELENA])]);
    expect(screen.getByRole('status')).toHaveTextContent(
      /^Evento encerrado\. 2 presenças removidas\.$/,
    );
    expect(await screen.findByRole('note')).toHaveTextContent('Evento encerrado');
    expect(statusButton()).toHaveAccessibleName(`Reabrir evento ${OPEN_NAME}`);
    expect(statusButton()).toHaveFocus();
    for (const name of ['Ana Souza', 'Helena Prado']) {
      const row = rowOf(name);
      expect(controls(row), `${name} sem ação no evento encerrado`).toEqual([]);
      expect(row).toHaveTextContent('Elegível');
      expect(row).not.toHaveTextContent('Presente');
    }
    expect(screen.queryAllByRole('button', { name: /^Remover presença/ })).toEqual([]);
    expect(screen.queryAllByRole('button', { name: /^Confirmar presença/ })).toEqual([]);
  });

  it('rn020 a stale reload of the students that still brings the removed exam does not bring the row back', async () => {
    const { user } = await openExamDay();
    // From now on the students come as read before the closing (Helena still held there).
    const staleHelena = await listStudents(await examinerApi(), { active: true });
    server.use(http.get(STUDENTS_URL, () => HttpResponse.json(staleHelena)));
    const { confirm } = await secondStepWithList(user);
    await user.click(confirm);
    await dialogGone();

    await waitFor(() => {
      expect(screen.getByRole('note')).toHaveTextContent('Evento encerrado');
    });
    const row = rowOf('Helena Prado');
    expect(controls(row)).toEqual([]);
    expect(row).toHaveTextContent('Elegível');
    expect(row).not.toHaveTextContent('Presente');
    expect(staleHelena.find((student) => student.id === HELENA)?.exam_in_progress?.exam_id).toBe(
      examIdOf(HELENA),
    );
  });

  it('rn020 the list came back empty: "Encerrar evento" closes with the empty list and the notice "Evento encerrado."', async () => {
    const closings = recordClosings();
    const { user } = await openExamDay();
    const first = await openFirstStep(user);
    decideExamOf(db, HELENA);
    const dialog = await toSecondStep(user, first);
    const confirm = await within(dialog).findByRole('button', { name: 'Encerrar evento' });
    passActivationDelay();
    await user.click(confirm);
    expect(dialog).toHaveTextContent(NO_PENDING);
    await dialogGone();

    expect(closings.map((request) => request.body)).toEqual([{ remove_attendance_of: [] }]);
    expect(screen.getByRole('status')).toHaveTextContent(/^Evento encerrado\.$/);
    expect(await screen.findByRole('note')).toHaveTextContent('Evento encerrado');
  });

  it('rn020 "a lista mudou": only "Fechar" with the focus, and the students, the exams and the events reload', async () => {
    const { user } = await openExamDay();
    const { dialog, confirm } = await secondStepWithList(user);
    holdInProgress(db, ANA, 0);
    const reads: string[] = [];
    const record = ({ request }: { request: Request }) => {
      const url = new URL(request.url);
      reads.push(`${url.pathname}${url.searchParams.has('include') ? '?include' : ''}`);
      return undefined;
    };
    server.use(
      http.get(STUDENTS_URL, record),
      http.get(EVENTS_URL, record),
      http.get(OPEN_EXAMS_URL, record),
    );
    await user.click(confirm);

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(FAILURE);
    expect(alert).toHaveTextContent(LIST_CHANGED);
    expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
    await expectFocusOn(visibleClose(dialog));
    await waitFor(() => {
      expect(reads).toEqual(
        expect.arrayContaining(['/students', '/events', `/events/${OPEN}/exams`]),
      );
    });
    // The list of the window is not read again while it shows the refusal.
    expect(reads).not.toContain(`/events/${OPEN}/exams?include`);

    await user.click(visibleClose(dialog)!);
    await dialogGone();
    expect(statusButton()).toHaveFocus();
    // The exam day now shows Ana present, and the event still open.
    expect(controls(rowOf('Ana Souza'))).toContain('Remover presença de Ana Souza');
    expect(screen.queryByRole('note')).toBeNull();
  });

  it.each([390, 320])(
    'rn020 at %i px: both steps in full screen; the notice and the cards after the closing',
    async (width) => {
      setViewportWidth(width);
      const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
      await screen.findByRole('list', { name: LIST });
      await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
      const first = await screen.findByRole('dialog', { name: FIRST_TITLE });
      await within(first).findByRole('button', { name: CLOSE_ANYWAY });
      expect(first).toHaveAttribute('data-full-screen', 'true');

      const dialog = await toSecondStep(user, first);
      await within(dialog).findByRole('list', { name: LIST_LABEL });
      expect(dialog).toHaveAttribute('data-full-screen', 'true');
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
      passActivationDelay();
      await user.click(
        within(dialog).getByRole('button', { name: 'Encerrar e remover 1 presença' }),
      );
      await dialogGone();

      expect(screen.getByRole('status')).toHaveTextContent(
        'Evento encerrado. 1 presença removida.',
      );
      const cards = screen.getByRole('list', { name: LIST });
      const helena = within(cards)
        .getAllByRole('listitem')
        .find((card) => card.textContent.includes('Helena Prado'))!;
      expect(controls(helena)).toEqual([]);
      expect(helena).toHaveTextContent('Elegível');
    },
  );
});
