/**
 * The buttons of the second step of the closing with removals ignore the activation for 500 ms
 * after they appear (§ 6.5, RN016, RN020, #211; decision of 2026-12-02). The second click of a
 * double click on "Encerrar mesmo assim", or a repeated Enter, lands on the button that took its
 * place: "Cancelar" while the list loads (it would close the dialog), or "Encerrar e remover N
 * presenças" once the list is there (it would remove the attendances before the examiner saw
 * them). The red button counts from when it appears, not from when the step started. Nothing
 * changes on the screen; Esc and the X of the title close as before; the first step, the common
 * closing and the reopening take the first click.
 *
 * jsdom has no layout, so "the same place" is the button that took the place of "Encerrar mesmo
 * assim": the buttons are aligned to the right, and it is the last one. The clock of the delay is
 * fake (`performance`, `CLOSING_FAKE_CLOCK`): it only moves when the test moves it, so the time
 * between two clicks is exact.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExamEvent } from '../../../src/api/types';
import { SECOND_STEP_ACTIVATION_DELAY_MS } from '../../../src/features/events/eventStatusChange';
import { createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import {
  CLOSE_ANYWAY,
  CLOSING_FAKE_CLOCK,
  FIRST_TITLE,
  HELENA,
  LIST_LABEL,
  NO_PENDING,
  OPEN,
  OPEN_EXAMS_URL,
  OPEN_NAME,
  SECOND_TITLE,
  buttonTexts,
  closingBody,
  decideExamOf,
  expectFocusOn,
  listedStudents,
  openFirstStep,
  recordClosings,
} from './closingHelpers';
import { dialogGone, gate, openEvents, recordRequests, writes } from './helpers';

const RED_BUTTON = 'Encerrar e remover 1 presença';

let db: MockDb;

function stored(id: string): ExamEvent | undefined {
  return db.events.find((candidate) => candidate.id === id);
}

function statusButton(): HTMLElement {
  return screen.getByRole('button', { name: /^(Encerrar|Reabrir) evento Exame novembro\/2026$/ });
}

/** The button where "Encerrar mesmo assim" was: the last one, at the right. */
function samePlace(dialog: HTMLElement): HTMLElement | undefined {
  return within(dialog).getAllByRole('button').at(-1);
}

/** Moves the fake clock of the delay, with no waiting. */
function elapse(ms: number): void {
  vi.advanceTimersByTime(ms);
}

/**
 * Real time, longer than a dialog takes to leave the screen (its exit transition, about 200 ms,
 * runs for real in the suite): a dialog a click had closed would be gone by then, and a request
 * it had sent would have reached the mock. The clock of the delay (`performance`) does not move.
 */
const LONGER_THAN_CLOSING_MS = 400;

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, LONGER_THAN_CLOSING_MS));
  });
}

/** Holds the read of the list of the second step until `release()`. */
function holdTheList() {
  const held = gate();
  server.use(
    http.get(OPEN_EXAMS_URL, async ({ request }) => {
      if (new URL(request.url).searchParams.has('include')) await held.wait;
      return undefined;
    }),
  );
  return held;
}

/** On the screen with no change during the delay: neither disabled nor announced as such. */
function expectLooksReady(button: HTMLElement): void {
  expect(button).toBeEnabled();
  expect(button).not.toHaveAttribute('aria-disabled');
  expect(button).not.toHaveAttribute('data-disabled');
}

/** The notice of the screen (role `status`), once the dialog is gone. */
async function notice(): Promise<string> {
  await dialogGone();
  return screen.getByRole('status').textContent;
}

describe('the buttons of the second step ignore the activation for 500 ms after they appear (§ 6.5, RN020, #211)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn020 the delay is 500 ms', () => {
    expect(SECOND_STEP_ACTIVATION_DELAY_MS).toBe(500);
  });

  describe('double click on "Encerrar mesmo assim"', () => {
    it('rn020 the list came before the second click: on the red button it sends nothing, and the list stays on the screen', async () => {
      const closings = recordClosings();
      const requests = recordRequests();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await user.click(within(first).getByRole('button', { name: CLOSE_ANYWAY }));
      const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
      const confirm = await within(dialog).findByRole('button', { name: RED_BUTTON });

      expect(samePlace(dialog)).toBe(confirm);
      expectLooksReady(confirm);
      await user.click(confirm);
      await settle();

      expect(closings).toEqual([]);
      expect(writes(requests)).toEqual([]);
      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(dialog);
      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Cancelar', RED_BUTTON]);
      expect(stored(OPEN)?.status).toBe('OPEN');
    });

    it('rn020 the list still loading: the second click, on "Cancelar", does not close the dialog; the list comes after it', async () => {
      const held = holdTheList();
      const closings = recordClosings();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await user.click(within(first).getByRole('button', { name: CLOSE_ANYWAY }));
      const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
      const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });

      expect(samePlace(dialog)).toBe(cancel);
      expectLooksReady(cancel);
      await user.click(cancel);
      await settle();

      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(dialog);
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        'Carregando alunos com exame em andamento…',
      );
      held.release();
      await within(dialog).findByRole('list', { name: LIST_LABEL });
      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      expect(closings).toEqual([]);
    });
  });

  describe('Enter repeated on "Encerrar mesmo assim" (the focus goes to "Cancelar")', () => {
    it('rn020 Enter twice with the list loading: the second one, on "Cancelar", does not close the dialog', async () => {
      const held = holdTheList();
      const closings = recordClosings();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await expectFocusOn(within(first).getByRole('button', { name: 'Cancelar' }));
      await user.tab();
      expect(within(first).getByRole('button', { name: CLOSE_ANYWAY })).toHaveFocus();

      await user.keyboard('{Enter}{Enter}');
      await settle();

      const dialog = screen.getByRole('dialog', { name: SECOND_TITLE });
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
      expect(within(dialog).getByRole('status')).toHaveTextContent(
        'Carregando alunos com exame em andamento…',
      );
      held.release();
      await within(dialog).findByRole('list', { name: LIST_LABEL });
      expect(closings).toEqual([]);
    });

    it('rn020 the list came before the next Enter (or Space): on "Cancelar", it neither closes the dialog nor sends', async () => {
      const closings = recordClosings();
      const { user } = await openEvents();
      await openFirstStep(user);
      await user.tab();
      await user.keyboard('{Enter}');
      const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
      await within(dialog).findByRole('list', { name: LIST_LABEL });
      const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
      expect(cancel).toHaveFocus();

      await user.keyboard('{Enter}');
      await user.keyboard(' ');
      await settle();

      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(dialog);
      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      expect(cancel).toHaveFocus();
      expect(closings).toEqual([]);
    });
  });

  describe('after the delay', () => {
    it('rn020 "Cancelar" takes the click 500 ms after the step started, also while the list loads', async () => {
      holdTheList();
      const closings = recordClosings();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await user.click(within(first).getByRole('button', { name: CLOSE_ANYWAY }));
      const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
      const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });

      elapse(SECOND_STEP_ACTIVATION_DELAY_MS - 1);
      await user.click(cancel);
      await settle();
      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(dialog);

      elapse(1);
      await user.click(cancel);
      await dialogGone();
      expect(statusButton()).toHaveFocus();
      expect(closings).toEqual([]);
      expect(stored(OPEN)?.status).toBe('OPEN');
    });

    it('rn020 the red button counts from when it appears (the list ready), not from the start of the step; then it sends the list shown, once', async () => {
      const held = holdTheList();
      const closings = recordClosings();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await user.click(within(first).getByRole('button', { name: CLOSE_ANYWAY }));
      const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
      // The list takes longer than the delay to come.
      elapse(SECOND_STEP_ACTIVATION_DELAY_MS + 100);
      held.release();
      const confirm = await within(dialog).findByRole('button', { name: RED_BUTTON });

      await user.click(confirm);
      await settle();
      expect(closings, 'clique logo que o botão apareceu').toEqual([]);

      elapse(SECOND_STEP_ACTIVATION_DELAY_MS - 1);
      await user.click(confirm);
      await settle();
      expect(closings, 'clique 499 ms depois de o botão aparecer').toEqual([]);
      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(dialog);

      elapse(1);
      await user.click(confirm);
      expect(await notice()).toBe('Evento encerrado. 1 presença removida.');
      expect(closings.map((request) => request.body)).toEqual([closingBody([HELENA])]);
      expect(stored(OPEN)?.status).toBe('CLOSED');
    });

    it('rn020 "Encerrar evento" of the empty list follows the same rule, then closes with the empty list', async () => {
      const closings = recordClosings();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      decideExamOf(db, HELENA);
      await user.click(within(first).getByRole('button', { name: CLOSE_ANYWAY }));
      const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
      const confirm = await within(dialog).findByRole('button', { name: 'Encerrar evento' });
      expect(dialog).toHaveTextContent(NO_PENDING);
      expect(samePlace(dialog)).toBe(confirm);
      expectLooksReady(confirm);

      await user.click(confirm);
      await settle();
      elapse(SECOND_STEP_ACTIVATION_DELAY_MS - 1);
      await user.click(confirm);
      await settle();
      expect(closings).toEqual([]);
      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(dialog);

      elapse(1);
      await user.click(confirm);
      expect(await notice()).toBe('Evento encerrado.');
      expect(closings.map((request) => request.body)).toEqual([{ remove_attendance_of: [] }]);
    });
  });

  describe('what does not change', () => {
    it.each(['Esc', 'o X do título'])(
      'rn020 %s closes the second step at once, during the delay',
      async (how) => {
        const closings = recordClosings();
        const { user } = await openEvents();
        const first = await openFirstStep(user);
        await user.click(within(first).getByRole('button', { name: CLOSE_ANYWAY }));
        const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
        await within(dialog).findByRole('button', { name: RED_BUTTON });

        if (how === 'Esc') {
          await user.keyboard('{Escape}');
        } else {
          const close = within(dialog)
            .getAllByRole('button', { name: 'Fechar' })
            .find((button) => button.textContent.trim() === '');
          await user.click(close!);
        }
        await dialogGone();
        expect(statusButton()).toHaveFocus();
        expect(closings).toEqual([]);
      },
    );

    it('rn016 the first step takes the first click: "Cancelar" closes it as soon as it appears', async () => {
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await user.click(within(first).getByRole('button', { name: 'Cancelar' }));
      await dialogGone();
      expect(statusButton()).toHaveFocus();
    });

    it('rn016 the common closing and the reopening take the first click: "Encerrar" and "Reabrir" send their PUT at once', async () => {
      decideExamOf(db, HELENA);
      const requests = recordRequests();
      const closings = recordClosings();
      const { user } = await openEvents();

      await user.click(statusButton());
      const closing = await screen.findByRole('dialog', { name: FIRST_TITLE });
      await user.click(await within(closing).findByRole('button', { name: 'Encerrar' }));
      expect(await notice()).toBe('Evento encerrado.');

      await waitFor(() => {
        expect(statusButton()).toHaveAccessibleName(`Reabrir evento ${OPEN_NAME}`);
      });
      await user.click(statusButton());
      const reopening = await screen.findByRole('dialog', { name: 'Reabrir evento' });
      await user.click(within(reopening).getByRole('button', { name: 'Reabrir' }));
      expect(await notice()).toBe('Evento reaberto.');

      // Each PUT goes with only the status (#221).
      expect(writes(requests).map((request) => [request.method, request.body])).toStrictEqual([
        ['PUT', { status: 'CLOSED' }],
        ['PUT', { status: 'OPEN' }],
      ]);
      expect(closings).toEqual([]);
    });
  });
});
