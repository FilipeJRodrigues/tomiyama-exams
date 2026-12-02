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
 *
 * Adaptado no QA do #210 (decisão do responsável de 2026-12-02): o evento encerrado aceita a
 * remoção (204) e mantém o "Remover presença" do exame em andamento, então fechar o evento já
 * não tira o botão da linha. O caso do 400 "Evento encerrado" virou dois:
 * - o mesmo defeito por outro caminho que ainda tira o botão depois do "Fechar": o exame decidido
 *   pelo sensei (RN008a) num evento encerrado, com a recusa 409 "Exame já decidido";
 * - a API antiga (no ar durante o deploy do #210) ainda recusando com 400 "Evento encerrado": a
 *   recarga mostra o evento encerrado, o botão fica na linha e o foco continua nele.
 * O caso do 409 no evento aberto continua como era.
 */
import { focusManager, type QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { decideInProgress, dialogGone, gate } from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

const OPEN = MOCK_EVENT_IDS.open;
const LIST = 'Alunos do evento';
const TITLE = 'Remover presença';
const EVENTS_URL = `${TEST_API_URL}/events`;
const STUDENTS_URL = `${TEST_API_URL}/students`;
const OPEN_EXAMS_URL = `${EVENTS_URL}/${OPEN}/exams`;
const HELENA_URL = `${OPEN_EXAMS_URL}/7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08`;
const REMOVE_HELENA = 'Remover presença de Helena Prado';
const OPEN_HELENA = 'Abrir exame de Helena Prado';
const CLOSED_NOTE = 'Evento encerrado';

let db: MockDb;

function setEventStatus(status: 'OPEN' | 'CLOSED') {
  db.events = db.events.map((event) => (event.id === OPEN ? { ...event, status } : event));
}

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

/**
 * Opens Helena's confirmation in the event `OPEN` (open or closed at the start), lets `change`
 * happen elsewhere, holds the reloads of the refusal, confirms, and acts on "Fechar" before the
 * reloads are over. Returns with the reloads still held.
 */
async function closeRefusalBeforeReload(change: () => void) {
  const rendered = await renderApp({
    route: `/dia-do-exame?evento=${OPEN}`,
    signedInAs: 'examiner',
  });
  await screen.findByRole('table', { name: LIST });
  await rendered.user.click(
    within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
  );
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
  await rendered.user.click(confirm);
  await within(dialog).findByRole('alert');
  await waitFor(() => {
    expect(visibleClose(dialog)).toHaveFocus();
  });

  // "Fechar" before the reload is over.
  await rendered.user.keyboard('{Enter}');
  await dialogGone();
  return { ...rendered, reload };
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
    { what: '409 "Exame já decidido", evento aberto', status: 'OPEN' as const },
    // #210: an exam left in progress in a closed event (data from before #198), decided by the
    // sensei (RN008a) while another examiner removes the attendance there.
    { what: '409 "Exame já decidido", evento encerrado (#210)', status: 'CLOSED' as const },
  ])(
    'rn020 $what: o foco não se perde quando a recarga tira o "Remover presença" da linha',
    async ({ status }) => {
      setEventStatus(status);
      const { queryClient, reload } = await closeRefusalBeforeReload(() => {
        decideInProgress(db);
      });
      // The stale row still has the button, and the focus went back to it.
      expect(
        within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
        `o foco está em ${describeFocus()}`,
      ).toHaveFocus();

      reload.release();
      await settle(queryClient);
      // The row caught up with the API: no "Remover presença" any more.
      expect(screen.queryByRole('button', { name: REMOVE_HELENA })).toBeNull();
      if (status === 'CLOSED') expect(screen.getByRole('note')).toHaveTextContent(CLOSED_NOTE);

      const link = within(rowOf('Helena Prado')).getByRole('link', { name: OPEN_HELENA });
      const title = screen.getByRole('heading', { level: 1, name: 'Dia do exame' });
      expect(
        [link, title].includes(document.activeElement as HTMLElement),
        `o foco deveria estar em "${OPEN_HELENA}" ou no título; está em ${describeFocus()}`,
      ).toBe(true);
    },
  );

  it('rn020 API antiga com 400 "Evento encerrado" (deploy do #210): a recarga mostra o evento encerrado, o "Remover presença" fica na linha e o foco continua nele', async () => {
    const { queryClient, reload } = await closeRefusalBeforeReload(() => {
      setEventStatus('CLOSED');
      server.use(
        http.delete(
          HELENA_URL,
          () => HttpResponse.json({ message: 'Evento encerrado' }, { status: 400 }),
          { once: true },
        ),
      );
    });
    const button = within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA });
    expect(button, `o foco está em ${describeFocus()}`).toHaveFocus();

    reload.release();
    await settle(queryClient);
    // The screen caught up: the event is closed, and its exam in progress keeps the button.
    expect(screen.getByRole('note')).toHaveTextContent(CLOSED_NOTE);
    expect(
      within(rowOf('Helena Prado')).getByRole('button', { name: REMOVE_HELENA }),
      'o mesmo botão continua na linha',
    ).toBe(button);
    expect(button, `o foco está em ${describeFocus()}`).toHaveFocus();
  });
});
