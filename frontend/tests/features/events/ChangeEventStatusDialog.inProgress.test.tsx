/**
 * The closing confirmation counts the exams in progress (§ 6.3, § 6.5, RN008a, RN016, #198),
 * beyond the regression tests of the card: the loading state, the focus on "Fechar" (§ 6.7), a
 * new count at each opening, and a fresh read even when the exam day has the list cached.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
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

let db: MockDb;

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
    // The same button turns into "Fechar" and keeps the focus (§ 6.7).
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });
    expect(cancel).toHaveTextContent('Fechar');
    expect(cancel).toHaveFocus();
    expect(within(dialog).queryByRole('status')).toBeNull();
  });

  it('rn016 with exams in progress the focus starts on "Fechar", and Esc closes', async () => {
    const { user, dialog, trigger } = await openClose('/eventos');
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });
    const close = within(dialog)
      .getAllByRole('button', { name: 'Fechar' })
      .find((button) => button.textContent.trim() === 'Fechar');
    await waitFor(() => {
      expect(close).toHaveFocus();
    });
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
});
