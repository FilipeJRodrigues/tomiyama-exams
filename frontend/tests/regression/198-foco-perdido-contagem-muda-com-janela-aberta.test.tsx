/**
 * Erro (QA do #198, etapa 2, 2026-11-30): a janela de encerrar (`ChangeEventStatusDialog`) conta
 * os exames em andamento com `useEventInProgressCount`, que usa a mesma chave de cache da lista
 * de exames do evento e segue viva enquanto a janela está aberta (a volta do foco à janela relê,
 * `refetchOnWindowFocus`). Com 0 em andamento, o examinador leva o foco ao "Encerrar" (Tab). Se,
 * antes de confirmar, outro examinador confirma uma presença no evento e a janela do navegador
 * volta ao foco, a releitura traz 1 em andamento. A janela troca para o aviso e o "Encerrar",
 * que tinha o foco, some. O foco cai no `body`, dentro de um diálogo modal (§ 6.7). O mesmo
 * acontece com o `PUT` a caminho (o "Encerrar" ocupado some).
 * Esperado: o foco não se perde. Se a janela passar a mostrar a recusa, o foco vai ao "Fechar"
 * (o mesmo botão que era "Cancelar", como na abertura com N > 0). Se a contagem ficar a da
 * abertura, o foco fica no "Encerrar". Os dois desenhos passam nos dois primeiros casos. No
 * terceiro, com o `PUT` a caminho, a API recusa o encerramento (409 de exames em andamento) em
 * qualquer desenho: a janela mostra a mensagem dela e só "Fechar", que recebe o foco (decisão
 * do master no reteste, § 6.5).
 * Issue: #198
 */
import { focusManager, type QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { EVENTS_URL, decideInProgress, gate } from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

/** "Exame novembro/2026", open. */
const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';
const REFUSAL_START = 'Não é possível encerrar o evento com exames em andamento.';

let db: MockDb;

/** Another examiner confirms Ana in the open event: an exam in progress there. */
function confirmedElsewhere() {
  const template = db.exams[0];
  if (!template) throw new Error('sem exame nos dados de vitrine');
  db.exams.push({
    ...template,
    id: '6f2c8d1e-4b3a-4c5d-9e6f-0a1b2c3d4e01',
    event_id: OPEN,
    student_id: ANA,
    status: 'IN_PROGRESS',
    decided_by_id: null,
    decided_at: null,
  });
}

/** The browser window gets the focus back (TanStack Query reloads the active queries). */
async function windowRefocus(queryClient: QueryClient) {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(queryClient.isFetching() + queryClient.isMutating()).toBe(0);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The visible "Fechar" (the X of the title is also named "Fechar"). */
function visibleClose(dialog: HTMLElement): HTMLElement | undefined {
  return within(dialog)
    .queryAllByRole('button', { name: 'Fechar' })
    .find((button) => button.textContent.trim() === 'Fechar');
}

/** Opens the closing confirmation and puts the focus on "Encerrar" with Tab. */
async function focusOnConfirm(route: string, table: string) {
  const rendered = await renderApp({ route, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: table });
  await rendered.user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
  const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
  const confirm = await within(dialog).findByRole('button', { name: 'Encerrar' });
  await rendered.user.tab();
  expect(confirm).toHaveFocus();
  return { ...rendered, dialog, confirm };
}

/**
 * The focus is not lost: on "Fechar" if the dialog now refuses, else still on "Encerrar".
 */
async function expectFocusKept(dialog: HTMLElement, confirm: HTMLElement) {
  await waitFor(() => {
    const refused = dialog.textContent.includes(REFUSAL_START);
    const expected = refused ? visibleClose(dialog) : confirm;
    expect(document.activeElement, 'o foco não se perde no body').not.toBe(document.body);
    expect(document.activeElement).toBe(expected);
  });
}

describe('janela de encerrar: a contagem muda com a janela aberta (§ 6.5, § 6.7, RN016, #198)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    // No exam in progress at the opening: the dialog offers "Encerrar".
    decideInProgress(db);
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  it('lista de Eventos: foco no "Encerrar", a releitura traz 1 em andamento; o foco não se perde', async () => {
    const { dialog, confirm, queryClient } = await focusOnConfirm('/eventos', 'Eventos');
    confirmedElsewhere();
    await windowRefocus(queryClient);
    await expectFocusKept(dialog, confirm);
  });

  it('Dia do exame: foco no "Encerrar", a releitura traz 1 em andamento; o foco não se perde', async () => {
    const { dialog, confirm, queryClient } = await focusOnConfirm(
      '/dia-do-exame',
      'Alunos do evento',
    );
    confirmedElsewhere();
    await windowRefocus(queryClient);
    await expectFocusKept(dialog, confirm);
  });

  it('com o PUT a caminho: a releitura traz 1 em andamento; o foco não se perde', async () => {
    const hold = gate();
    server.use(
      http.put(`${EVENTS_URL}/:id`, async () => {
        await hold.wait;
        return undefined;
      }),
    );
    const { dialog, confirm, user, queryClient } = await focusOnConfirm('/eventos', 'Eventos');
    await user.keyboard('{Enter}');
    confirmedElsewhere();
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    hold.release();
    await waitFor(() => {
      expect(queryClient.isFetching() + queryClient.isMutating()).toBe(0);
    });
    await expectFocusKept(dialog, confirm);
  });
});
