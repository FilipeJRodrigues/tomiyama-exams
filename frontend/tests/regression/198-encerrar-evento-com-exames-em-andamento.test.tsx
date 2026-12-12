/**
 * Erro (relatado pelo responsável em 2026-11-30): a janela de encerrar evento
 * (`ChangeEventStatusDialog`, aberta pela lista de Eventos, § 6.5, e pelo "Encerrar evento" do Dia
 * do exame, § 6.3) deixava encerrar um evento com exames em andamento. Ela ainda dizia que "o
 * sensei ainda pode decidir os exames em andamento", o que incentivava encerrar com exames em
 * aberto. O aluno ficava preso nesse exame (RN005), e a presença dele em outro evento era recusada
 * com 409. Desde a etapa 1 (PR #201), a API recusa esse encerramento com 409 (RN008a, RN016).
 * Esperado (decisão do responsável e do master):
 * 1. ao abrir para encerrar um evento aberto, a janela lê os exames do evento
 *    (`GET /events/{id}/exams`) e conta os `IN_PROGRESS`; enquanto lê, mostra um estado de
 *    carregamento e não deixa confirmar;
 * 2. com N > 0: um aviso com o texto da API ("Não é possível encerrar o evento com exames em
 *    andamento. Decida ou remova a presença de 1 aluno primeiro." ou "… de N alunos primeiro."),
 *    sem o botão de confirmar (nem desabilitado, § 6.4/§ 6.7), só "Fechar", e nenhum `PUT`;
 * 3. com 0: a pergunta "Encerrar o evento “{nome}” ({dd/mm/aaaa})? A presença e a marcação dos
 *    itens ficam bloqueadas. O evento pode ser reaberto depois.", e "Encerrar" funciona como antes;
 * 4. se a leitura falha, vale a confirmação normal (a API faz a guarda); se o `PUT` responde 409
 *    (corrida), a janela mostra a mensagem da API, como já fazia;
 * 5. reabrir não muda: não lê exames e mantém o texto.
 * Os casos marcados "guarda" passam hoje e não podem quebrar com a correção.
 * Issue: #198
 *
 * Atualização (#211, decisão do responsável de 2026-12-02): com N > 0, o item 2 passa a ser o
 * aviso com o texto da API, "Cancelar" (com o foco) e "Encerrar mesmo assim", que não envia nada e
 * só leva à confirmação que lista os alunos e remove as presenças deles (`POST /events/{id}/close`).
 * A proteção do defeito continua: com exames em andamento, nenhum "Encerrar" comum (nem
 * desabilitado), nenhum `PUT`, e o aluno nunca fica preso sem aviso.
 *
 * Atualização (#221, decisão do responsável de 2026-12-11): o `PUT` de "Encerrar" e "Reabrir" vai
 * só com a situação, `{ status }`, sem o nome em cache; a API mantém o nome gravado. As guardas
 * que conferem o corpo esperam esse corpo exato e o nome gravado sem mudança.
 */
import type { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { EVENTS_URL, dialogGone, gate, recordRequests, writes } from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

/** "Exame novembro/2026", 21/11/2026, open; Helena's exam is in progress there. */
const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
/** "Exame março/2026", 01/03/2026, closed. */
const CLOSED = MOCK_EVENT_IDS.closed;
const CLOSED_NAME = 'Exame março/2026';
const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';

const OPEN_EXAMS_URL = `${EVENTS_URL}/${OPEN}/exams`;
const EVENTS_ROUTE = '/eventos';
const EXAM_DAY_ROUTE = '/dia-do-exame';

const REFUSAL_ONE =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.';
const REFUSAL_TWO =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 2 alunos primeiro.';
const REFUSAL_START = 'Não é possível encerrar';
const CLOSE_QUESTION =
  'Encerrar o evento “Exame novembro/2026” (21/11/2026)? A presença e a marcação dos itens ficam bloqueadas. O evento pode ser reaberto depois.';
const OLD_HINT = 'o sensei ainda pode decidir';
const REOPEN_TEXT =
  'Reabrir o evento “Exame março/2026” (01/03/2026)? A presença e a marcação dos itens voltam a ser permitidas.';

let db: MockDb;

function stored(id: string) {
  const event = db.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

function inProgressIn(eventId: string): number {
  return db.exams.filter((exam) => exam.event_id === eventId && exam.status === 'IN_PROGRESS')
    .length;
}

/** The 409 of the backend (backend/README.md, "Encerrar exige não haver exame em andamento"). */
function refusal(count: number): string {
  const who = count === 1 ? '1 aluno' : `${String(count)} alunos`;
  return `Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de ${who} primeiro.`;
}

/**
 * The simulated API of the showcase data, with the guard of `PUT /events/{id}` of the etapa 1:
 * closing an open event with exams in progress answers 409 and saves nothing.
 */
function installApi() {
  db = createMockDb({ includeShowcase: true });
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  server.use(
    http.put(`${EVENTS_URL}/:id`, async ({ request, params }) => {
      const body = (await request.clone().json()) as { status?: unknown };
      const event = db.events.find((candidate) => candidate.id === params.id);
      if (event?.status !== 'OPEN' || body.status !== 'CLOSED') return undefined;
      const count = inProgressIn(event.id);
      if (count === 0) return undefined;
      return HttpResponse.json({ message: refusal(count) }, { status: 409 });
    }),
  );
}

/** The student gets an exam in progress in `eventId` (a copy of Helena's, the only one). */
function holdInProgress(studentId: string, eventId: string) {
  const template = db.exams.find((exam) => exam.status === 'IN_PROGRESS');
  if (!template) throw new Error('sem exame em andamento nos dados de vitrine');
  db.exams.push({
    ...template,
    id: `6f2c8d1e-4b3a-4c5d-9e6f-${eventId.slice(-2)}${studentId.slice(-10)}`,
    event_id: eventId,
    student_id: studentId,
  });
}

/** The sensei decided every exam of the event: none is in progress there any more. */
function decideAll(eventId: string) {
  db.exams = db.exams.map((exam) =>
    exam.event_id === eventId && exam.status === 'IN_PROGRESS'
      ? {
          ...exam,
          status: 'APPROVED' as const,
          decided_by_id: exam.created_by,
          decided_at: '2026-11-21T15:00:00+00:00',
        }
      : exam,
  );
}

/** "Encerrar" of the open event on the events screen (§ 6.5). */
async function openFromEvents() {
  const rendered = await renderApp({ route: EVENTS_ROUTE, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: 'Eventos' });
  await rendered.user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
  const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
  return { ...rendered, dialog };
}

/** "Encerrar evento" beside the picker of the exam day (§ 6.3), on the open event. */
async function openFromExamDay() {
  const rendered = await renderApp({ route: EXAM_DAY_ROUTE, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: 'Alunos do evento' });
  const trigger = screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` });
  await rendered.user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
  return { ...rendered, dialog, trigger };
}

function isPressable(button: HTMLElement | null): button is HTMLElement {
  return (
    button !== null &&
    !button.hasAttribute('disabled') &&
    button.getAttribute('data-loading') !== 'true'
  );
}

/** "Encerrar", once the dialog lets it be pressed (after reading the exams, if it reads them). */
async function pressableConfirm(dialog: HTMLElement, timeout?: number): Promise<HTMLElement> {
  let confirm: HTMLElement | null = null;
  await waitFor(
    () => {
      confirm = within(dialog).queryByRole('button', { name: 'Encerrar' });
      expect(isPressable(confirm), '"Encerrar" pronto para confirmar').toBe(true);
    },
    timeout === undefined ? undefined : { timeout },
  );
  return confirm!;
}

/** The dialog is done reading: it refuses, or "Encerrar" can be pressed (the old dialog). */
async function dialogReady(dialog: HTMLElement) {
  await waitFor(() => {
    const refused = dialog.textContent.includes(REFUSAL_START);
    const confirm = within(dialog).queryByRole('button', { name: 'Encerrar' });
    expect(refused || isPressable(confirm), 'a janela terminou de ler os exames').toBe(true);
  });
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

/** A loading state a screen reader hears, or a button busy loading. */
function loadingShown(dialog: HTMLElement): boolean {
  return (
    within(dialog).queryAllByRole('status').length > 0 ||
    within(dialog).queryAllByRole('progressbar').length > 0 ||
    dialog.querySelector('[aria-busy="true"], [data-loading="true"]') !== null
  );
}

const CLOSE_ANYWAY = 'Encerrar mesmo assim';

/**
 * Every write under `/events/…` (#211): the `PUT` of the event and also the `POST` of the closing
 * that removes the attendances, which `recordRequests` does not see.
 */
function recordAllWrites(): string[] {
  const sent: string[] = [];
  server.use(
    http.all(`${EVENTS_URL}/*`, ({ request }) => {
      if (request.method !== 'GET') sent.push(`${request.method} ${request.url}`);
      return undefined;
    }),
  );
  return sent;
}

/**
 * With exams in progress (#211): besides the X of the title ("Fechar"), only "Cancelar", with the
 * focus, and "Encerrar mesmo assim", in this order. No "Encerrar" of the common closing (not even
 * disabled): it is what sent the `PUT` that left the students held.
 */
async function expectRefusalWithCloseAnyway(dialog: HTMLElement) {
  const buttons = within(dialog).getAllByRole('button');
  const titleClose = within(dialog)
    .queryAllByRole('button', { name: 'Fechar' })
    .filter((button) => button.textContent.trim() === '');
  const others = buttons
    .filter((button) => !titleClose.includes(button))
    .map((button) => button.textContent.trim() || (button.getAttribute('aria-label') ?? '?'));
  expect(others, 'botões além do X do título').toEqual(['Cancelar', CLOSE_ANYWAY]);
  expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
  const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
  expect(cancel).toBeEnabled();
  expect(within(dialog).getByRole('button', { name: CLOSE_ANYWAY })).toBeEnabled();
  await waitFor(() => {
    expect(cancel, 'o foco em "Cancelar"').toHaveFocus();
  });
}

describe('Janela de encerrar evento com exames em andamento (§ 6.3, § 6.5, RN005, RN008a, RN016, #198)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    installApi();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('pela lista de Eventos (§ 6.5)', () => {
    it('com 1 exame em andamento: o aviso com o texto da API, "Cancelar" com o foco e "Encerrar mesmo assim", sem PUT (#211)', async () => {
      const sent = recordAllWrites();
      const { dialog, queryClient } = await openFromEvents();
      await waitFor(() => {
        expect(dialog).toHaveTextContent(REFUSAL_ONE);
      });
      expect(within(dialog).getByRole('alert')).toHaveTextContent(REFUSAL_ONE);
      await expectRefusalWithCloseAnyway(dialog);
      await settle(queryClient);
      expect(sent, 'pedido enviado com exame em andamento').toEqual([]);
    });

    it('com 2 exames em andamento: "… de 2 alunos primeiro.", "Cancelar" e "Encerrar mesmo assim", sem PUT (#211)', async () => {
      holdInProgress(ANA, OPEN);
      const sent = recordAllWrites();
      const { dialog, queryClient } = await openFromEvents();
      await waitFor(() => {
        expect(dialog).toHaveTextContent(REFUSAL_TWO);
      });
      await expectRefusalWithCloseAnyway(dialog);
      await settle(queryClient);
      expect(sent, 'pedido enviado com exame em andamento').toEqual([]);
    });

    it('com 1 exame em andamento: nada na janela envia o PUT', async () => {
      const requests = recordRequests();
      const sent = recordAllWrites();
      const { user, dialog, queryClient } = await openFromEvents();
      await dialogReady(dialog);

      // The old dialog offered "Encerrar" here; pressing it is what sent the PUT.
      const confirm = within(dialog).queryByRole('button', { name: 'Encerrar' });
      if (confirm) await user.click(confirm);
      await settle(queryClient);

      expect(writes(requests), 'PUT enviado com exame em andamento').toEqual([]);
      expect(stored(OPEN).status).toBe('OPEN');

      // #211: "Encerrar mesmo assim" sends nothing either; it only leads to the list.
      const anyway = within(dialog).queryByRole('button', { name: CLOSE_ANYWAY });
      if (anyway) await user.click(anyway);
      await settle(queryClient);
      expect(sent, 'pedido enviado por "Encerrar mesmo assim"').toEqual([]);
      expect(stored(OPEN).status).toBe('OPEN');
    });

    it('enquanto lê os exames: estado de carregamento, o GET dos exames e nada de encerrar; depois, "Cancelar" e "Encerrar mesmo assim" (#211)', async () => {
      const held = gate();
      const reads: string[] = [];
      server.use(
        http.get(OPEN_EXAMS_URL, async ({ request }) => {
          reads.push(request.url);
          await held.wait;
          return undefined;
        }),
      );
      const requests = recordRequests();
      const sent = recordAllWrites();
      const { dialog } = await openFromEvents();

      await waitFor(() => {
        expect(loadingShown(dialog), 'estado de carregamento na janela').toBe(true);
      });
      expect(reads.length, 'GET /events/{id}/exams ao abrir a janela').toBeGreaterThan(0);
      // A click on "Encerrar", if it is there, may not confirm while the count is unknown.
      const confirm = within(dialog).queryByRole('button', { name: 'Encerrar' });
      if (confirm) fireEvent.click(confirm);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(writes(requests), 'PUT enviado antes de contar os exames').toEqual([]);

      held.release();
      await waitFor(() => {
        expect(dialog).toHaveTextContent(REFUSAL_ONE);
      });
      await expectRefusalWithCloseAnyway(dialog);
      expect(sent, 'pedido enviado com exame em andamento').toEqual([]);
    });

    it('com 0 em andamento (só exames decididos): a pergunta nova, sem "o sensei ainda pode decidir"', async () => {
      decideAll(OPEN);
      const { dialog } = await openFromEvents();
      await waitFor(() => {
        expect(dialog).toHaveTextContent(CLOSE_QUESTION);
      });
      expect(dialog).not.toHaveTextContent(OLD_HINT);
      expect(dialog).not.toHaveTextContent(REFUSAL_START);
      expect(await pressableConfirm(dialog)).toBeEnabled();
    });

    it('guarda: com 0 em andamento, "Encerrar" envia o PUT e encerra, como antes', async () => {
      decideAll(OPEN);
      const requests = recordRequests();
      const { user, dialog } = await openFromEvents();
      await user.click(await pressableConfirm(dialog));
      await dialogGone();

      // Only the status since #221: without `name` the API keeps the stored one.
      expect(writes(requests)).toStrictEqual([
        { method: 'PUT', url: `${EVENTS_URL}/${OPEN}`, body: { status: 'CLOSED' } },
      ]);
      expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'CLOSED' });
    });

    it('guarda: a leitura dos exames falha; vale a confirmação normal, e o 409 da API aparece na janela', async () => {
      server.use(
        http.get(OPEN_EXAMS_URL, () =>
          HttpResponse.json({ message: 'Erro interno.' }, { status: 500 }),
        ),
      );
      const requests = recordRequests();
      const { user, dialog } = await openFromEvents();
      // Room for retries of the read, if the dialog asks for them.
      await user.click(await pressableConfirm(dialog, 10000));

      await waitFor(() => {
        expect(dialog).toHaveTextContent(REFUSAL_ONE);
      });
      const alerts = within(dialog).getAllByRole('alert');
      const refused = alerts.find((alert) => alert.textContent.includes(REFUSAL_ONE));
      expect(refused).toHaveTextContent('Não foi possível encerrar');
      expect(writes(requests).map((request) => request.method)).toEqual(['PUT']);
      expect(stored(OPEN).status).toBe('OPEN');
      expect(screen.getByRole('dialog', { name: 'Encerrar evento' })).toBeInTheDocument();
    });

    it('guarda: corrida, a leitura mostra 0 e o PUT responde 409; a janela mostra a mensagem da API', async () => {
      // Helena's exam is still in progress in the API, but the dialog's read came without it.
      server.use(http.get(OPEN_EXAMS_URL, () => HttpResponse.json([])));
      const { user, dialog } = await openFromEvents();
      await user.click(await pressableConfirm(dialog));

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível encerrar');
      expect(alert).toHaveTextContent(REFUSAL_ONE);
      expect(stored(OPEN).status).toBe('OPEN');
      expect(screen.getByRole('dialog', { name: 'Encerrar evento' })).toBeInTheDocument();
    });

    it('guarda: reabrir não lê exames e mantém o texto, mesmo com exame em andamento antigo no evento', async () => {
      // Data from before the closing guard: an exam still in progress in the closed event.
      holdInProgress(CARLA, CLOSED);
      const examReads: string[] = [];
      server.use(
        http.get(`${EVENTS_URL}/:id/exams`, ({ request }) => {
          examReads.push(request.url);
          return undefined;
        }),
      );
      const requests = recordRequests();
      const { user, queryClient } = await renderApp({
        route: EVENTS_ROUTE,
        signedInAs: 'examiner',
      });
      await screen.findByRole('table', { name: 'Eventos' });
      await user.click(screen.getByRole('button', { name: `Reabrir evento ${CLOSED_NAME}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Reabrir evento' });
      await settle(queryClient);

      expect(dialog).toHaveTextContent(REOPEN_TEXT);
      expect(dialog).not.toHaveTextContent(REFUSAL_START);
      expect(examReads, 'GET dos exames ao reabrir').toEqual([]);
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeEnabled();

      await user.click(within(dialog).getByRole('button', { name: 'Reabrir' }));
      await dialogGone();
      // Only the status since #221: without `name` the API keeps the stored one.
      expect(writes(requests)).toStrictEqual([
        { method: 'PUT', url: `${EVENTS_URL}/${CLOSED}`, body: { status: 'OPEN' } },
      ]);
      expect(stored(CLOSED)).toMatchObject({ name: CLOSED_NAME, status: 'OPEN' });
    });
  });

  describe('pelo "Encerrar evento" do Dia do exame (§ 6.3)', () => {
    it('com 1 exame em andamento: o aviso com o texto da API, "Cancelar" com o foco e "Encerrar mesmo assim", sem PUT (#211)', async () => {
      const sent = recordAllWrites();
      const { dialog, queryClient } = await openFromExamDay();
      await waitFor(() => {
        expect(dialog).toHaveTextContent(REFUSAL_ONE);
      });
      expect(within(dialog).getByRole('alert')).toHaveTextContent(REFUSAL_ONE);
      await expectRefusalWithCloseAnyway(dialog);
      await settle(queryClient);
      expect(sent, 'pedido enviado com exame em andamento').toEqual([]);
    });

    it('com 1 exame em andamento: nenhum PUT; "Cancelar" fecha e o foco volta ao "Encerrar evento" (#211)', async () => {
      const requests = recordRequests();
      const sent = recordAllWrites();
      const { user, dialog, trigger, queryClient } = await openFromExamDay();
      await dialogReady(dialog);

      // The old dialog offered "Encerrar" here; pressing it is what sent the PUT.
      const confirm = within(dialog).queryByRole('button', { name: 'Encerrar' });
      if (confirm) await user.click(confirm);
      await settle(queryClient);
      expect(writes(requests), 'PUT enviado com exame em andamento').toEqual([]);

      await expectRefusalWithCloseAnyway(dialog);
      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      await dialogGone();
      expect(trigger).toHaveFocus();
      expect(sent, 'pedido enviado com exame em andamento').toEqual([]);
      expect(stored(OPEN).status).toBe('OPEN');
      expect(screen.queryByRole('note')).not.toBeInTheDocument();
    });

    it('com 0 em andamento (só exames decididos): a pergunta nova, sem "o sensei ainda pode decidir"', async () => {
      decideAll(OPEN);
      const { dialog } = await openFromExamDay();
      await waitFor(() => {
        expect(dialog).toHaveTextContent(CLOSE_QUESTION);
      });
      expect(dialog).not.toHaveTextContent(OLD_HINT);
      expect(dialog).not.toHaveTextContent(REFUSAL_START);
      expect(await pressableConfirm(dialog)).toBeEnabled();
    });
  });
});
