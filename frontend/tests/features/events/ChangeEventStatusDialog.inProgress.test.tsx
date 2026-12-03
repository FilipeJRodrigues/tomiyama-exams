/**
 * The closing confirmation counts the exams in progress (§ 6.3, § 6.5, RN008a, RN016, #198),
 * beyond the regression tests of the card: the loading state, the focus on "Cancelar" beside
 * "Encerrar mesmo assim" (#211, § 6.7), a new count at each opening, a fresh read even when the
 * exam day has the list cached, the count of the opening kept while the dialog is open, and the
 * 409s of the `PUT` (exams in progress: only "Fechar"; "Tente de novo": a new try).
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { EVENTS_URL, decideInProgress, dialogGone, gate } from './helpers';

const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
const REFUSAL =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.';
const QUESTION =
  'Encerrar o evento “Exame novembro/2026” (21/11/2026)? A presença e a marcação dos itens ficam bloqueadas. O evento pode ser reaberto depois.';
const TRY_AGAIN = 'Outra alteração está em andamento. Tente de novo.';
const CLOSE_ANYWAY = 'Encerrar mesmo assim';
const OPEN_EXAMS_URL = `${EVENTS_URL}/${OPEN}/exams`;

let db: MockDb;

function stored(id: string) {
  const event = db.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

/** The visible "Fechar" (the X of the title is also named "Fechar"). */
function visibleClose(dialog: HTMLElement): HTMLElement | undefined {
  return within(dialog)
    .queryAllByRole('button', { name: 'Fechar' })
    .find((button) => button.textContent.trim() === 'Fechar');
}

/** The browser window gets the focus back: TanStack Query reloads what asks for it. */
async function windowRefocus() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function openClose(route: string) {
  const rendered = await renderApp({ route, signedInAs: 'examiner' });
  const trigger = await screen.findByRole('button', { name: `Encerrar evento ${OPEN_NAME}` });
  await rendered.user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
  return { ...rendered, dialog, trigger };
}

describe('closing confirmation with exams in progress (#198)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  it('rn016 while counting: "Carregando exames do evento…" and only "Cancelar", which has the focus', async () => {
    const held = gate();
    server.use(
      http.get(`${EVENTS_URL}/${OPEN}/exams`, async () => {
        await held.wait;
        return undefined;
      }),
    );
    const { dialog } = await openClose('/eventos');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Carregando exames do evento…');
    expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });

    held.release();
    // The same "Cancelar" keeps the focus, and "Encerrar mesmo assim" comes beside it (#211).
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });
    expect(cancel).toHaveTextContent('Cancelar');
    expect(cancel).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: CLOSE_ANYWAY })).toBeEnabled();
    expect(within(dialog).queryByRole('status')).toBeNull();
  });

  it('rn016 with exams in progress the focus starts on "Cancelar", beside "Encerrar mesmo assim", and Esc closes', async () => {
    const { user, dialog, trigger } = await openClose('/eventos');
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });
    expect(within(dialog).getByRole('button', { name: CLOSE_ANYWAY })).toBeEnabled();
    expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
    expect(within(dialog).getByRole('alert')).toHaveTextContent(REFUSAL);
    expect(dialog).not.toHaveTextContent(QUESTION);

    await user.keyboard('{Escape}');
    await dialogGone();
    expect(trigger).toHaveFocus();
  });

  it('rn016 each opening counts again: after the decision, the question and "Encerrar"', async () => {
    const { user, dialog } = await openClose('/eventos');
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });
    await user.keyboard('{Escape}');
    await dialogGone();

    decideInProgress(db);
    await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const again = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    expect(await within(again).findByRole('button', { name: 'Encerrar' })).toBeEnabled();
    expect(again).toHaveTextContent(QUESTION);
    expect(again).not.toHaveTextContent(REFUSAL);
  });

  it('rn016 on the exam day, the cached list of the event does not stand in for the count', async () => {
    const rendered = await renderApp({ route: '/dia-do-exame', signedInAs: 'examiner' });
    await screen.findByRole('table', { name: 'Alunos do evento' });
    // The sensei decides Helena's exam elsewhere: the cached list still has it in progress.
    decideInProgress(db);
    const held = gate();
    server.use(
      http.get(`${EVENTS_URL}/${OPEN}/exams`, async () => {
        await held.wait;
        return undefined;
      }),
    );
    await rendered.user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    // The new read is on its way: the cached list is not shown as a refusal meanwhile.
    expect(within(dialog).getByRole('status')).toHaveTextContent('Carregando exames do evento…');
    expect(dialog).not.toHaveTextContent(REFUSAL);
    held.release();
    expect(await within(dialog).findByRole('button', { name: 'Encerrar' })).toBeEnabled();
    expect(dialog).toHaveTextContent(QUESTION);
    expect(dialog).not.toHaveTextContent(REFUSAL);
  });
  it('rn016 the count of the opening stays while the dialog is open: no new read, still "Cancelar" and "Encerrar mesmo assim"', async () => {
    const reads: string[] = [];
    server.use(
      http.get(OPEN_EXAMS_URL, ({ request }) => {
        reads.push(request.url);
        return undefined;
      }),
    );
    const { dialog } = await openClose('/eventos');
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });
    expect(reads).toHaveLength(1);

    // The sensei decides Helena's exam meanwhile, and the window gets the focus back.
    decideInProgress(db);
    await windowRefocus();

    expect(reads, 'a janela não relê os exames enquanto está aberta').toHaveLength(1);
    expect(dialog).toHaveTextContent(REFUSAL);
    expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: CLOSE_ANYWAY })).toBeEnabled();
    expect(cancel).toHaveFocus();
  });

  it('rn016 the 409 of exams in progress after a count of 0: the API message, only "Fechar", with the focus', async () => {
    // The read came without Helena's exam (a race): the dialog offers "Encerrar".
    server.use(http.get(OPEN_EXAMS_URL, () => HttpResponse.json([])));
    const { user, dialog, trigger } = await openClose('/eventos');
    const confirm = await within(dialog).findByRole('button', { name: 'Encerrar' });
    await user.tab();
    expect(confirm).toHaveFocus();
    await user.keyboard('{Enter}');

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível encerrar');
    expect(alert).toHaveTextContent(REFUSAL);
    // Nothing to answer any more: no question, no "Encerrar" (not even disabled), no "Cancelar".
    expect(dialog).not.toHaveTextContent(QUESTION);
    expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Cancelar' })).toBeNull();
    const close = visibleClose(dialog);
    await waitFor(() => {
      expect(close).toHaveFocus();
    });
    expect(stored(OPEN).status).toBe('OPEN');

    await user.keyboard('{Enter}');
    await dialogGone();
    expect(trigger).toHaveFocus();
    expect(stored(OPEN).status).toBe('OPEN');
  });

  it('rn016 the other 409 ("Tente de novo"): the message, the question and "Encerrar" for a new try', async () => {
    decideInProgress(db);
    let refusals = 0;
    server.use(
      http.put(`${EVENTS_URL}/${OPEN}`, () => {
        if (refusals > 0) return undefined;
        refusals += 1;
        return HttpResponse.json({ message: TRY_AGAIN }, { status: 409 });
      }),
    );
    const { user, dialog } = await openClose('/eventos');
    const confirm = await within(dialog).findByRole('button', { name: 'Encerrar' });
    await user.tab();
    await user.keyboard('{Enter}');

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível encerrar');
    expect(alert).toHaveTextContent(TRY_AGAIN);
    expect(dialog).toHaveTextContent(QUESTION);
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeEnabled();
    await waitFor(() => {
      expect(confirm).toBeEnabled();
    });
    expect(confirm).toHaveFocus();

    await user.keyboard('{Enter}');
    await dialogGone();
    expect(stored(OPEN).status).toBe('CLOSED');
  });
});
