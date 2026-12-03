/**
 * Erro: na tela de Eventos (§ 6.5), o examinador entra na segunda etapa de "Encerrar evento"
 * ("Encerrar mesmo assim") e fecha a janela enquanto a lista dos alunos ainda carrega (Esc, o X do
 * título ou "Cancelar"; rede lenta). O foco volta ao "Encerrar evento {nome}" da linha. Se outro
 * examinador excluiu o evento depois da primeira etapa, a leitura da lista chega depois com o 404
 * "Evento não encontrado", e desde a rodada da trava do clique duplo (#211) esse 404 marca o
 * evento como excluído mesmo com a janela já fechada: a linha sai da tabela levando o botão com o
 * foco, e o foco cai no `body`. Quem usa teclado ou leitor de tela perde o lugar na página.
 * Esperado (§ 6.7): o foco nunca se perde. A linha sai (o evento foi excluído) e o foco vai ao
 * título "Eventos", como quando a janela fecha depois do mesmo 404 ou do 404 do `POST` (o
 * `statusChangeClosed` da tela já faz isso quando o evento sumiu antes de a janela fechar).
 * Issue: #211
 *
 * O Dia do exame (§ 6.3) já trata o mesmo caso (o foco vai ao título quando o evento some), e
 * fica coberto em `tests/features/events/ChangeEventStatusDialog.activationDelay.qa.test.tsx`.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import {
  CLOSING_FAKE_CLOCK,
  OPEN,
  OPEN_EXAMS_URL,
  OPEN_NAME,
  expectFocusOn,
  openFirstStep,
  passActivationDelay,
  recordClosings,
  toSecondStep,
} from '../features/events/closingHelpers';
import { dialogGone, gate, openEvents } from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';

let db: MockDb;

function statusButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: `Encerrar evento ${OPEN_NAME}` });
}

/** Holds the read of the list of the second step (`include=marked_count`) until `release()`. */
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

describe('regressão #211: o 404 da lista chega depois de a janela fechar e o foco cai no body', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['Esc', 'o X do título', '"Cancelar"'])(
    'rn020 %s enquanto a lista carrega; o evento foi excluído e o 404 tira a linha: o foco vai ao título "Eventos"',
    async (how) => {
      const held = holdTheList();
      const closings = recordClosings();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      const dialog = await toSecondStep(user, first);
      // Another examiner removes the attendances and deletes the event after the first step.
      db.exams = db.exams.filter((exam) => exam.event_id !== OPEN);
      db.events = db.events.filter((event) => event.id !== OPEN);

      if (how === 'Esc') {
        await user.keyboard('{Escape}');
      } else if (how === 'o X do título') {
        const close = within(dialog)
          .getAllByRole('button', { name: 'Fechar' })
          .find((button) => button.textContent.trim() === '');
        await user.click(close!);
      } else {
        passActivationDelay();
        await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      }
      await dialogGone();
      expect(statusButton(), 'o foco volta ao botão da linha').toHaveFocus();

      // The read of the list, still on its way, gets the 404 "Evento não encontrado".
      held.release();
      await waitFor(() => {
        expect(statusButton(), 'o evento excluído sai da lista').toBeNull();
      });
      await expectFocusOn(screen.getByRole('heading', { level: 1, name: 'Eventos' }));
      expect(closings).toEqual([]);
    },
  );
});
