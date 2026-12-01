/**
 * Erro: no Dia do exame (§ 6.3), "Remover presença" (RN020) recusado porque a situação mudou
 * (409 "Exame já decidido" ou 400 "Evento encerrado") deixa só "Fechar" e recarrega alunos, exames
 * e eventos. Se o examinador aciona "Fechar" antes de essa recarga terminar (rede lenta no
 * tatame), o foco volta ao "Remover presença" da linha, que ainda está na tela com os dados
 * antigos. Quando a recarga chega, a linha perde esse botão (exame decidido ou evento encerrado) e
 * o foco cai no `body`: quem usa teclado ou leitor de tela perde o lugar na página.
 * Esperado (§ 6.7): o foco nunca se perde. Depois da recarga, ele fica no que a linha tem agora
 * ("Abrir exame de {aluno}", como quando "Fechar" é acionado depois da recarga) ou, se não der,
 * no título da tela.
 * Issue: #199
 */
import { focusManager, type QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { decideInProgress, dialogGone, gate } from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

const OPEN = MOCK_EVENT_IDS.open;
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const TITLE = 'Remover presença';
const EVENTS_URL = `${TEST_API_URL}/events`;
const STUDENTS_URL = `${TEST_API_URL}/students`;
const OPEN_EXAMS_URL = `${EVENTS_URL}/${OPEN}/exams`;
const REMOVE_HELENA = 'Remover presença de Helena Prado';
const OPEN_HELENA = 'Abrir exame de Helena Prado';

let db: MockDb;

function rowOf(name: string): HTMLElement {
  const table = screen.getByRole('table', { name: LIST });
  return within(table).getByRole('rowheader', { name }).closest('tr')!;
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

/** What has the focus, for the failure message. */
function describeFocus(): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'body (foco perdido)';
  return `${active.tagName.toLowerCase()} "${active.getAttribute('aria-label') ?? active.textContent}"`;
}

describe('Dia do exame: "Fechar" da recusa antes de a recarga terminar (§ 6.3, § 6.7, RN020, #199)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  it.each([
    {
      what: '409 "Exame já decidido"',
      change: () => {
        decideInProgress(db);
      },
    },
    {
      what: '400 "Evento encerrado"',
      change: () => {
        db.events = db.events.map((event) =>
          event.id === OPEN ? { ...event, status: 'CLOSED' as const } : event,
        );
      },
    },
  ])(
    'rn020 $what: o foco não se perde quando a recarga tira o "Remover presença" da linha',
    async ({ change }) => {
      const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
      await screen.findByRole('table', { name: LIST });
      await user.click(within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }));
      const dialog = await screen.findByRole('dialog', { name: TITLE });
      const confirm = await within(dialog).findByRole('button', { name: TITLE });

      // The situation changes elsewhere, and the reloads of the refusal are slow.
      change();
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
      await user.click(confirm);
      await within(dialog).findByRole('alert');
      await waitFor(() => {
        expect(visibleClose(dialog)).toHaveFocus();
      });

      // "Fechar" before the reload is over.
      await user.keyboard('{Enter}');
      await dialogGone();

      reload.release();
      await settle(queryClient);
      // The row caught up with the API: no "Remover presença" any more.
      expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();

      const link = within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA });
      const title = screen.getByRole('heading', { level: 1, name: 'Dia do exame' });
      expect(
        [link, title].includes(document.activeElement as HTMLElement),
        `o foco deveria estar em "${OPEN_HELENA}" ou no título; está em ${describeFocus()}`,
      ).toBe(true);
    },
  );
});
