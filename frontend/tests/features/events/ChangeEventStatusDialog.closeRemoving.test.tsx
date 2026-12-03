/**
 * Closing an event with exams in progress, removing their attendances (§ 6.5, RN016, RN020,
 * #211; decision of 2026-12-02), from the events screen. The exam day uses the same window
 * (`ExamDayPage.closeRemoving.test.tsx`).
 *
 * - First step: the refusal of today, "Cancelar" (with the focus) and "Encerrar mesmo assim",
 *   which sends nothing.
 * - Second step ("Encerrar evento e remover presenças"): the list read when it starts
 *   (`include=marked_count`; loading with only "Cancelar"; a failed read with "Tentar de novo"),
 *   the marks (0, 1, N), "Encerrar e remover 1 presença / N presenças", the limit of 33, the list
 *   that came empty ("Encerrar evento"), the body of the `POST` equal to the list shown.
 * - Each refusal of the `POST`: outdated (list changed, already closed, 404) → only "Fechar" and
 *   the lists reload; "Outra alteração", 503 and the network → a new try. A double click sends
 *   one `POST`; nothing closes the dialog while it is on its way.
 * - The notice with 0, 1 and N; the focus at each step (never on the body); the phone.
 */
import { focusManager, QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExamEvent, ExamWithMarkCount } from '../../../src/api/types';
import { AppProviders } from '../../../src/app/AppProviders';
import { createMockAuth } from '../../../src/auth/mockAuth';
import { ChangeEventStatusDialog } from '../../../src/features/events/ChangeEventStatusDialog';
import { createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import {
  ALREADY_CLOSED,
  ANA,
  BUSY,
  CARLA,
  CLOSE_ANYWAY,
  CLOSE_URL,
  CLOSING_FAKE_CLOCK,
  FAILURE,
  FIRST_TITLE,
  HELENA,
  LIST_CHANGED,
  LIST_LABEL,
  NETWORK,
  NO_PENDING,
  OPEN,
  OPEN_EXAMS_URL,
  OPEN_NAME,
  SECOND_TEXT,
  SECOND_TITLE,
  TOO_MANY,
  TRY_AGAIN,
  buttonTexts,
  closingBody,
  decideExamOf,
  dropFocusToBody,
  examIdOf,
  expectFocusOn,
  holdInProgress,
  listedStudents,
  manyInProgress,
  openFirstStep,
  passActivationDelay,
  recordClosings,
  recordMarkedReads,
  refusal,
  secondStepWithList,
  toSecondStep,
  visibleClose,
} from './closingHelpers';
import { EVENTS_URL, dialogGone, gate, openEvents, recordRequests, writes } from './helpers';

let db: MockDb;

function stored(id: string): ExamEvent | undefined {
  return db.events.find((candidate) => candidate.id === id);
}

function statusButton(): HTMLElement {
  return screen.getByRole('button', { name: /^(Encerrar|Reabrir) evento Exame novembro\/2026$/ });
}

/** The notice of the screen (role `status`), once the dialog is gone. */
async function notice(): Promise<HTMLElement> {
  await dialogGone();
  return screen.getByRole('status');
}

describe('closing with exams in progress, removing the attendances (§ 6.5, RN016, RN020, #211)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('first step', () => {
    it('rn016 the refusal of today, "Cancelar" with the focus and "Encerrar mesmo assim"; nothing is sent', async () => {
      const requests = recordRequests();
      const closings = recordClosings();
      const { user } = await openEvents();
      const dialog = await openFirstStep(user);

      expect(within(dialog).getByRole('alert')).toHaveTextContent(refusal(1));
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Cancelar', CLOSE_ANYWAY]);
      await expectFocusOn(within(dialog).getByRole('button', { name: 'Cancelar' }));
      expect(writes(requests)).toEqual([]);
      expect(closings).toEqual([]);
      expect(stored(OPEN)?.status).toBe('OPEN');
    });

    it('rn016 "Cancelar" closes it and the focus goes back to "Encerrar"; no step is kept for the next opening', async () => {
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await toSecondStep(user, first);
      const second = screen.getByRole('dialog', { name: SECOND_TITLE });
      const cancel = await within(second).findByRole('button', { name: 'Cancelar' });
      passActivationDelay();
      await user.click(cancel);
      await dialogGone();
      expect(statusButton()).toHaveFocus();

      // A new opening starts again on the first step.
      const again = await openFirstStep(user);
      expect(again).toHaveTextContent(refusal(1));
      expect(stored(OPEN)?.status).toBe('OPEN');
    });
  });

  describe('second step', () => {
    it('rn020 reads the list when it starts: loading with only "Cancelar", then the text and the list, with the focus on "Cancelar"', async () => {
      const held = gate();
      server.use(
        http.get(OPEN_EXAMS_URL, async ({ request }) => {
          if (new URL(request.url).searchParams.has('include')) await held.wait;
          return undefined;
        }),
      );
      // Registered last, so it runs first: it sees the read before the gate holds it.
      const reads = recordMarkedReads();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      expect(reads, 'a lista com as marcações só é lida na segunda etapa').toEqual([]);

      const dialog = await toSecondStep(user, first);
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        'Carregando alunos com exame em andamento…',
      );
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Cancelar']);
      const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
      await expectFocusOn(cancel);
      expect(reads).toHaveLength(1);
      expect(new URL(reads[0] ?? '').searchParams.get('include')).toBe('marked_count');

      held.release();
      await within(dialog).findByRole('list', { name: LIST_LABEL });
      expect(dialog).toHaveTextContent(SECOND_TEXT);
      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      expect(within(dialog).queryByRole('status')).toBeNull();
      expect(buttonTexts(dialog)).toEqual([
        '[Fechar]',
        'Cancelar',
        'Encerrar e remover 1 presença',
      ]);
      expect(cancel).toHaveFocus();
      expect(reads).toHaveLength(1);
    });

    it('rn020 the marks of each student (0, 1, N) in alphabetical order, and "Encerrar e remover 3 presenças"', async () => {
      holdInProgress(db, ANA, 0);
      holdInProgress(db, CARLA, 1);
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user, 3);

      expect(listedStudents(dialog)).toEqual([
        'Ana Souza · nenhuma marcação',
        'Carla Mendes · 1 marcação',
        'Helena Prado · 3 marcações',
      ]);
      // The name and the marks are in the same item, read together.
      const items = within(within(dialog).getByRole('list', { name: LIST_LABEL })).getAllByRole(
        'listitem',
      );
      expect(items[1]?.tagName).toBe('LI');
      expect(within(items[1]!).getByText('Carla Mendes')).toBeInTheDocument();
      expect(confirm).toBeEnabled();
      expect(confirm).toHaveTextContent('Encerrar e remover 3 presenças');
    });

    it('rn020 1 presence: the POST sends exactly the list shown; the notice "Evento encerrado. 1 presença removida."', async () => {
      const closings = recordClosings();
      const requests = recordRequests();
      const { user } = await openEvents();
      const { confirm } = await secondStepWithList(user);
      await user.click(confirm);

      expect((await notice()).textContent).toBe('Evento encerrado. 1 presença removida.');
      expect(closings.map((request) => request.body)).toEqual([closingBody([HELENA])]);
      expect(closings[0]?.url).toBe(CLOSE_URL);
      // The common closing (`PUT`) is not used.
      expect(writes(requests)).toEqual([]);
      expect(stored(OPEN)?.status).toBe('CLOSED');
      expect(db.exams.some((exam) => exam.id === examIdOf(HELENA))).toBe(false);
      // The row shows the event closed, and the focus is back on its button.
      await waitFor(() => {
        expect(statusButton()).toHaveAccessibleName(`Reabrir evento ${OPEN_NAME}`);
      });
      expect(statusButton()).toHaveFocus();
    });

    it('rn020 N presences: the body lists each one, in the order shown; the notice "Evento encerrado. 3 presenças removidas."', async () => {
      holdInProgress(db, CARLA, 2);
      holdInProgress(db, ANA, 0);
      const closings = recordClosings();
      const { user } = await openEvents();
      const { confirm } = await secondStepWithList(user, 3);
      await user.click(confirm);

      expect((await notice()).textContent).toBe('Evento encerrado. 3 presenças removidas.');
      expect(closings.map((request) => request.body)).toEqual([closingBody([ANA, CARLA, HELENA])]);
      expect(db.exams.filter((exam) => exam.status === 'IN_PROGRESS')).toEqual([]);
      expect(stored(OPEN)?.status).toBe('CLOSED');
    });

    it('rn020 more than 33: the limit of the API, written, and the button disabled; nothing is sent', async () => {
      const closings = recordClosings();
      server.use(
        http.get(OPEN_EXAMS_URL, ({ request }) =>
          new URL(request.url).searchParams.has('include')
            ? HttpResponse.json(manyInProgress(34))
            : undefined,
        ),
      );
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      const dialog = await toSecondStep(user, first);
      const confirm = await within(dialog).findByRole('button', {
        name: 'Encerrar e remover 34 presenças',
      });

      expect(confirm).toBeDisabled();
      expect(within(dialog).getByRole('alert')).toHaveTextContent(TOO_MANY);
      expect(listedStudents(dialog)).toHaveLength(34);
      expect(listedStudents(dialog)[0]).toBe('Aluno 01 · nenhuma marcação');
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
      fireEvent.click(confirm);
      expect(closings).toEqual([]);
    });

    it('rn020 exactly 33: the button is enabled and there is no limit message', async () => {
      server.use(
        http.get(OPEN_EXAMS_URL, ({ request }) =>
          new URL(request.url).searchParams.has('include')
            ? HttpResponse.json(manyInProgress(33))
            : undefined,
        ),
      );
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      const dialog = await toSecondStep(user, first);
      const confirm = await within(dialog).findByRole('button', {
        name: 'Encerrar e remover 33 presenças',
      });
      expect(confirm).toBeEnabled();
      expect(dialog).not.toHaveTextContent(TOO_MANY);
    });

    it('rn020 the list came back empty: "Nenhum aluno…" and "Encerrar evento" with the empty list; the notice "Evento encerrado."', async () => {
      const closings = recordClosings();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      // The sensei decides Helena's exam before the second step reads the list.
      decideExamOf(db, HELENA);
      const dialog = await toSecondStep(user, first);
      const confirm = await within(dialog).findByRole('button', { name: 'Encerrar evento' });

      expect(dialog).toHaveTextContent(NO_PENDING);
      expect(dialog).not.toHaveTextContent(SECOND_TEXT);
      expect(within(dialog).queryByRole('list')).toBeNull();
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Cancelar', 'Encerrar evento']);
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();

      passActivationDelay();
      await user.click(confirm);
      expect((await notice()).textContent).toBe('Evento encerrado.');
      expect(closings.map((request) => request.body)).toEqual([{ remove_attendance_of: [] }]);
      expect(stored(OPEN)?.status).toBe('CLOSED');
    });

    it('rn020 the read fails: the error with "Tentar de novo" and "Cancelar"; trying again shows the list, and the focus is not lost', async () => {
      let failures = 1;
      server.use(
        http.get(OPEN_EXAMS_URL, ({ request }) => {
          if (!new URL(request.url).searchParams.has('include') || failures === 0) return undefined;
          failures -= 1;
          return HttpResponse.json({ message: BUSY }, { status: 503 });
        }),
      );
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      const dialog = await toSecondStep(user, first);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível carregar os alunos com exame em andamento');
      expect(alert).toHaveTextContent(BUSY);
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Tentar de novo', 'Cancelar']);
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();

      await user.click(within(dialog).getByRole('button', { name: 'Tentar de novo' }));
      await within(dialog).findByRole('list', { name: LIST_LABEL });
      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      expect(within(dialog).queryByRole('alert')).toBeNull();
      // "Tentar de novo" went away with the error: the focus goes to "Cancelar".
      await expectFocusOn(within(dialog).getByRole('button', { name: 'Cancelar' }));
    });

    it('rn020 the read gets the 404 of an event deleted after the first step: the message, only "Fechar" with the focus, no new read, and the event leaves the list', async () => {
      const reads = recordMarkedReads();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      // Another examiner removes the attendance and deletes the event meanwhile.
      db.exams = db.exams.filter((exam) => exam.event_id !== OPEN);
      db.events = db.events.filter((event) => event.id !== OPEN);
      const eventReads: string[] = [];
      server.use(
        http.get(EVENTS_URL, ({ request }) => {
          eventReads.push(request.url);
          return undefined;
        }),
      );
      const dialog = await toSecondStep(user, first);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível carregar os alunos com exame em andamento');
      expect(alert).toHaveTextContent('Evento não encontrado');
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
      await expectFocusOn(visibleClose(dialog));
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: `Encerrar evento ${OPEN_NAME}` })).toBeNull();
      });
      expect(eventReads.length, 'a lista de eventos é relida').toBeGreaterThan(0);
      expect(reads, 'o 404 não é lido de novo').toHaveLength(1);

      passActivationDelay();
      await user.click(visibleClose(dialog)!);
      await dialogGone();
      expect(screen.getByRole('heading', { level: 1, name: 'Eventos' })).toHaveFocus();
    });

    it('rn020 a failed read and then, on "Tentar de novo", the 404: only "Fechar", with the focus', async () => {
      let failures = 1;
      server.use(
        http.get(OPEN_EXAMS_URL, ({ request }) => {
          if (!new URL(request.url).searchParams.has('include') || failures === 0) return undefined;
          failures -= 1;
          return HttpResponse.json({ message: BUSY }, { status: 503 });
        }),
      );
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      const dialog = await toSecondStep(user, first);
      await within(dialog).findByRole('button', { name: 'Tentar de novo' });
      db.exams = db.exams.filter((exam) => exam.event_id !== OPEN);
      db.events = db.events.filter((event) => event.id !== OPEN);

      await user.click(within(dialog).getByRole('button', { name: 'Tentar de novo' }));
      await waitFor(() => {
        expect(within(dialog).getByRole('alert')).toHaveTextContent('Evento não encontrado');
      });
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
      await expectFocusOn(visibleClose(dialog));
    });

    it('rn020 an API of before #211 still answering (no `marked_count`): only the name, never "undefined"', async () => {
      const withoutMarks: ExamWithMarkCount = { ...manyInProgress(1)[0]! };
      delete withoutMarks.marked_count;
      const withMarks: ExamWithMarkCount = { ...manyInProgress(2)[1]!, marked_count: 1 };
      server.use(
        http.get(OPEN_EXAMS_URL, ({ request }) =>
          new URL(request.url).searchParams.has('include')
            ? HttpResponse.json([withoutMarks, withMarks])
            : undefined,
        ),
      );
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      const dialog = await toSecondStep(user, first);
      await within(dialog).findByRole('list', { name: LIST_LABEL });

      expect(listedStudents(dialog)).toEqual(['Aluno 01', 'Aluno 02 · 1 marcação']);
      expect(dialog).not.toHaveTextContent('undefined');
      expect(within(dialog).getByRole('button', { name: 'Encerrar e remover 2 presenças' })).toBe(
        within(dialog).getAllByRole('button').at(-1),
      );
    });

    it('rn020 the list stays that of the step while it is open: no new read on the window focus', async () => {
      const reads = recordMarkedReads();
      const { user } = await openEvents();
      const { dialog } = await secondStepWithList(user);
      holdInProgress(db, ANA, 0);
      // The browser window gets the focus back: TanStack Query reloads what asks for it.
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(reads).toHaveLength(1);
      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
    });
  });

  describe('refusals of the POST', () => {
    it('rn020 "a lista mudou": the message, only "Fechar" with the focus, and the lists reload; the next opening counts again', async () => {
      const { user, queryClient } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      // Another examiner confirms Ana in the event after the list was read.
      holdInProgress(db, ANA, 0);
      const eventReads: string[] = [];
      server.use(
        http.get(EVENTS_URL, ({ request }) => {
          eventReads.push(request.url);
          return undefined;
        }),
      );
      await user.click(confirm);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(FAILURE);
      expect(alert).toHaveTextContent(LIST_CHANGED);
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
      expect(within(dialog).queryByRole('list')).toBeNull();
      await expectFocusOn(visibleClose(dialog));
      await waitFor(() => {
        expect(eventReads.length, 'a lista de eventos é relida').toBeGreaterThan(0);
      });
      expect(queryClient.getQueryState(['events', OPEN, 'exams'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['eventExamsWithMarks', OPEN])?.isInvalidated).toBe(true);
      expect(stored(OPEN)?.status).toBe('OPEN');
      expect(db.exams.some((exam) => exam.id === examIdOf(HELENA))).toBe(true);

      await user.click(visibleClose(dialog)!);
      await dialogGone();
      expect(statusButton()).toHaveFocus();
      const again = await openFirstStep(user, 2);
      const second = await toSecondStep(user, again);
      await within(second).findByRole('list', { name: LIST_LABEL });
      expect(listedStudents(second)).toEqual([
        'Ana Souza · nenhuma marcação',
        'Helena Prado · 3 marcações',
      ]);
    });

    it('rn020 "o evento já está encerrado": the message, only "Fechar", and the list shows it closed', async () => {
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      // Another examiner closed it meanwhile (data of before the guard, with the exam).
      db.events = db.events.map((event) =>
        event.id === OPEN ? { ...event, status: 'CLOSED' as const } : event,
      );
      await user.click(confirm);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(ALREADY_CLOSED);
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
      await expectFocusOn(visibleClose(dialog));
      await waitFor(() => {
        expect(statusButton()).toHaveAccessibleName(`Reabrir evento ${OPEN_NAME}`);
      });
      await user.keyboard('{Escape}');
      await dialogGone();
      expect(statusButton()).toHaveFocus();
    });

    it('rn020 404, the event deleted meanwhile: the message, only "Fechar", and the event leaves the list', async () => {
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      db.events = db.events.filter((event) => event.id !== OPEN);
      await user.click(confirm);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Evento não encontrado');
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
      await expectFocusOn(visibleClose(dialog));
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: `Encerrar evento ${OPEN_NAME}` })).toBeNull();
      });
      await user.click(visibleClose(dialog)!);
      await dialogGone();
      expect(screen.getByRole('heading', { level: 1, name: 'Eventos' })).toHaveFocus();
    });

    it.each([
      [
        '409 "Outra alteração…"',
        () => HttpResponse.json({ message: TRY_AGAIN }, { status: 409 }),
        TRY_AGAIN,
      ],
      ['503', () => HttpResponse.json({ message: BUSY }, { status: 503 }), BUSY],
      ['a rede', () => HttpResponse.error(), NETWORK],
    ])(
      'rn020 %s: the message, the list and the button stay for a new try, which closes',
      async (_case, answer, message) => {
        let refusals = 1;
        server.use(
          http.post(CLOSE_URL, () => {
            if (refusals === 0) return undefined;
            refusals -= 1;
            return answer();
          }),
        );
        const closings = recordClosings();
        const { user } = await openEvents();
        const { dialog, confirm } = await secondStepWithList(user);
        await user.click(confirm);

        const alert = await within(dialog).findByRole('alert');
        expect(alert).toHaveTextContent(FAILURE);
        expect(alert).toHaveTextContent(message);
        expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
        expect(buttonTexts(dialog)).toEqual([
          '[Fechar]',
          'Cancelar',
          'Encerrar e remover 1 presença',
        ]);
        await waitFor(() => {
          expect(confirm).toBeEnabled();
        });
        expect(confirm).toHaveFocus();
        expect(stored(OPEN)?.status).toBe('OPEN');

        await user.click(confirm);
        expect((await notice()).textContent).toBe('Evento encerrado. 1 presença removida.');
        expect(closings.map((request) => request.body)).toEqual([
          closingBody([HELENA]),
          closingBody([HELENA]),
        ]);
      },
    );
  });

  describe('while the POST is on its way', () => {
    it('rn020 a double click sends one POST', async () => {
      const held = gate();
      server.use(
        http.post(CLOSE_URL, async () => {
          await held.wait;
          return undefined;
        }),
      );
      const closings = recordClosings();
      const { user } = await openEvents();
      const { confirm } = await secondStepWithList(user);
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      held.release();

      expect((await notice()).textContent).toBe('Evento encerrado. 1 presença removida.');
      expect(closings).toHaveLength(1);
    });

    it('rn020 Esc, the X and "Cancelar" do not close the dialog; the answer closes it', async () => {
      const held = gate();
      server.use(
        http.post(CLOSE_URL, async () => {
          await held.wait;
          return undefined;
        }),
      );
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      await user.click(confirm);
      await waitFor(() => {
        expect(confirm).toHaveAttribute('data-loading', 'true');
      });

      await user.keyboard('{Escape}');
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeDisabled();
      const close = within(dialog)
        .getAllByRole('button', { name: 'Fechar' })
        .find((button) => button.textContent.trim() === '');
      expect(close).toBeDisabled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBeInTheDocument();

      held.release();
      expect((await notice()).textContent).toBe('Evento encerrado. 1 presença removida.');
    });

    it('rn020 a real browser drops the focus of the busy button: a retryable refusal gives it back to the button', async () => {
      const held = gate();
      server.use(
        http.post(CLOSE_URL, async () => {
          await held.wait;
          return HttpResponse.json({ message: TRY_AGAIN }, { status: 409 });
        }),
      );
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      await user.click(confirm);
      dropFocusToBody();
      held.release();
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(TRY_AGAIN);
      await expectFocusOn(confirm);
    });

    it('rn020 a real browser drops the focus of the busy button: an outdated refusal gives it to "Fechar"', async () => {
      const held = gate();
      server.use(
        http.post(CLOSE_URL, async () => {
          await held.wait;
          return undefined;
        }),
      );
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      holdInProgress(db, ANA, 0);
      await user.click(confirm);
      dropFocusToBody();
      held.release();
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(LIST_CHANGED);
      await expectFocusOn(visibleClose(dialog));
    });
  });

  describe('on the phone (§ 6.7)', () => {
    it.each([390, 320])(
      'rn020 at %i px: both steps in full screen, the list and the buttons, "Cancelar" with the focus',
      async (width) => {
        setViewportWidth(width);
        holdInProgress(db, ANA, 0);
        const { user } = await renderApp({ route: '/eventos', signedInAs: 'examiner' });
        const cards = await screen.findByRole('list', { name: 'Eventos' });
        await user.click(
          within(cards).getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }),
        );
        const first = await screen.findByRole('dialog', { name: FIRST_TITLE });
        await within(first).findByRole('button', { name: CLOSE_ANYWAY });
        expect(first).toHaveAttribute('data-full-screen', 'true');

        const dialog = await toSecondStep(user, first);
        await within(dialog).findByRole('list', { name: LIST_LABEL });
        expect(dialog).toHaveAttribute('data-full-screen', 'true');
        expect(listedStudents(dialog)).toEqual([
          'Ana Souza · nenhuma marcação',
          'Helena Prado · 3 marcações',
        ]);
        expect(buttonTexts(dialog)).toEqual([
          '[Fechar]',
          'Cancelar',
          'Encerrar e remover 2 presenças',
        ]);
        expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
        // Long names and texts wrap instead of widening the dialog.
        expect(within(dialog).getByRole('list', { name: LIST_LABEL })).toHaveStyle({
          overflowWrap: 'anywhere',
        });
      },
    );
  });
});

describe('ChangeEventStatusDialog on its own: what `onChanged` and `onExamsGone` receive (#211)', () => {
  beforeEach(() => {
    // The clock of the delay of the buttons of the second step (`passActivationDelay`).
    vi.useFakeTimers({ toFake: ['performance'] });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function renderDialog() {
    const auth = createMockAuth(null);
    await auth.signIn({ email: 'pessoa@example.com', password: 'senha-teste', role: 'examiner' });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    const onChanged = vi.fn();
    const onExamsGone = vi.fn();
    const event = { ...stored(OPEN)! };
    const user = userEvent.setup({ delay: null });
    render(
      <AppProviders auth={auth} apiUrl={TEST_API_URL} queryClient={queryClient}>
        <ChangeEventStatusDialog
          event={event}
          opened
          fullScreen={false}
          onClose={() => undefined}
          onChanged={onChanged}
          onExamsGone={onExamsGone}
          onClosed={() => undefined}
        />
      </AppProviders>,
    );
    const first = await screen.findByRole('dialog', { name: FIRST_TITLE });
    await within(first).findByRole('button', { name: CLOSE_ANYWAY });
    return { user, first, onChanged, onExamsGone };
  }

  it('rn020 the closed event, the removed count and the exams that went away', async () => {
    holdInProgress(db, CARLA, 1);
    const { user, first, onChanged, onExamsGone } = await renderDialog();
    const dialog = await toSecondStep(user, first);
    const confirm = await within(dialog).findByRole('button', {
      name: 'Encerrar e remover 2 presenças',
    });
    passActivationDelay();
    await user.click(confirm);
    await waitFor(() => {
      expect(onChanged).toHaveBeenCalledTimes(1);
    });
    expect(onChanged).toHaveBeenCalledWith(
      expect.objectContaining({ id: OPEN, status: 'CLOSED' }),
      2,
    );
    expect(onExamsGone).toHaveBeenCalledWith([examIdOf(CARLA), examIdOf(HELENA)]);
  });

  it('rn020 with the empty list: 0 removed and no exam gone', async () => {
    const { user, first, onChanged, onExamsGone } = await renderDialog();
    decideExamOf(db, HELENA);
    const dialog = await toSecondStep(user, first);
    const confirm = await within(dialog).findByRole('button', { name: 'Encerrar evento' });
    passActivationDelay();
    await user.click(confirm);
    await waitFor(() => {
      expect(onChanged).toHaveBeenCalledTimes(1);
    });
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ status: 'CLOSED' }), 0);
    expect(onExamsGone).not.toHaveBeenCalled();
  });
});
