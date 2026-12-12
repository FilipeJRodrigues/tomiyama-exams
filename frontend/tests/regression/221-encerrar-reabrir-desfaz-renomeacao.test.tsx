/**
 * Erro (card #221, RN016): a janela de "Encerrar" / "Reabrir" evento (`ChangeEventStatusDialog`,
 * aberta pela lista de Eventos, § 6.5, e pelo "Encerrar evento" / "Reabrir evento" do Dia do
 * exame, § 6.3) envia no `PUT /events/{id}` o nome do evento como a tela o tem em cache
 * (`{ name: shown.name, status }`). Se outro examinador renomeou o evento e a lista ainda não foi
 * relida, encerrar ou reabrir grava o nome antigo por cima do novo: a renomeação some sem que
 * ninguém tenha pedido.
 * Esperado (decisão do responsável de 2026-12-11, opção (a); `backend/README.md`, "Nome opcional
 * no `PUT /events/{id}`"): a janela envia só a situação, `{ "status": "CLOSED" }` ao encerrar e
 * `{ "status": "OPEN" }` ao reabrir, nas duas telas, também na nova tentativa depois de uma recusa.
 * Sem `name`, a API mantém o nome gravado (o mais novo) e não o reescreve. O
 * `POST /events/{id}/close` (encerrar removendo as presenças, #211) não manda nome e não muda; o
 * formulário "Editar evento" (#212) continua mandando o nome, e a situação só quando ela muda.
 * Os casos marcados "guarda" passam hoje e não podem quebrar com a correção.
 * Issue: #221
 *
 * O servidor destes testes segue a API do #221 (`apiKeepingStoredName`): um `PUT` sem `name` (ou
 * com `null`) mantém o nome gravado; com `name`, responde a API simulada (`createHandlers`). Assim
 * cada caso daqui falha só pelo corpo que a janela envia. O simulador, que hoje recusa o pedido
 * sem nome, tem o próprio teste (`221-mock-put-evento-sem-nome-diferente-da-api.test.ts`).
 */
import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApiClient, type ApiClient } from '../../src/api/client';
import { queryKeys, updateEvent } from '../../src/api/queries';
import type { ExamEvent } from '../../src/api/types';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import {
  CLOSE_ANYWAY,
  CLOSE_URL,
  CLOSING_FAKE_CLOCK,
  HELENA,
  closingBody,
  recordClosings,
  refusal,
  secondStepWithList,
  visibleClose,
} from '../features/events/closingHelpers';
import {
  EVENTS_URL,
  decideInProgress,
  dialogGone,
  field,
  openEdit,
  openEvents,
  recordRequests,
  replaceText,
  statusSelect,
  tableRows,
  writes,
  type RecordedRequest,
} from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

/** "Exame novembro/2026", 21/11/2026, open (first row). */
const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
/** "Exame março/2026", 01/03/2026, closed (second row). */
const CLOSED = MOCK_EVENT_IDS.closed;
const CLOSED_NAME = 'Exame março/2026';

/** The names another examiner gives the events while this screen still shows the old ones. */
const RENAMED_OPEN = 'Exame de Verão 2027';
const RENAMED_CLOSED = 'Exame de março (turma da tarde)';

const TRY_AGAIN = 'Outra alteração está em andamento. Tente de novo.';
const BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const EXAM_DAY_ROUTE = '/dia-do-exame';

let db: MockDb;

function stored(id: string): ExamEvent {
  const event = db.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

function inProgressIn(eventId: string): number {
  return db.exams.filter((exam) => exam.event_id === eventId && exam.status === 'IN_PROGRESS')
    .length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `PUT /events/{id}` as the API answers it since #221 (`update_event` and `edits_name` in
 * `domain/events.py`): without `name` (or with `null`) the stored name is kept and not written;
 * the status is checked (400 "Situação: valor inválido"), closing an open event with exams in
 * progress is refused (409 of #198) and the answer is the event as the request built it. A body
 * with `name` goes on to the simulated API, which answers it as the API does.
 */
function apiKeepingStoredName() {
  server.use(
    http.put(`${EVENTS_URL}/:id`, async ({ request, params }) => {
      const body: unknown = await request.clone().json();
      if (!isRecord(body) || (body.name !== undefined && body.name !== null)) return undefined;
      const index = db.events.findIndex((candidate) => candidate.id === params.id);
      const existing = db.events[index];
      // The 404 "Evento não encontrado" of the simulated API.
      if (!existing) return undefined;
      const status = body.status ?? existing.status;
      if (status !== 'OPEN' && status !== 'CLOSED') {
        return HttpResponse.json({ message: 'Situação: valor inválido' }, { status: 400 });
      }
      if (existing.status === 'OPEN' && status === 'CLOSED') {
        const count = inProgressIn(existing.id);
        if (count > 0) return HttpResponse.json({ message: refusal(count) }, { status: 409 });
      }
      const saved: ExamEvent = { ...existing, status, updated_at: '2026-12-11T12:00:00+00:00' };
      db.events[index] = saved;
      return HttpResponse.json(saved);
    }),
  );
}

function installApi(options: { includeShowcase?: boolean } = {}) {
  db = createMockDb(options);
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  apiKeepingStoredName();
}

/** Another examiner, with a session of their own, on the same API. */
async function otherExaminer(): Promise<ApiClient> {
  const auth = createMockAuth(null);
  await auth.signIn({
    email: 'examinador-b@example.com',
    password: 'senha-teste',
    role: 'examiner',
  });
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
}

function puts(requests: readonly RecordedRequest[]): RecordedRequest[] {
  return writes(requests).filter((request) => request.method === 'PUT');
}

function bodies(requests: readonly RecordedRequest[]): unknown[] {
  return puts(requests).map((request) => request.body);
}

/** "Encerrar evento {nome}" of a row, then "Encerrar" once the dialog counted the exams. */
async function closeFromList(user: UserEvent, name: string) {
  await user.click(screen.getByRole('button', { name: `Encerrar evento ${name}` }));
  const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
  await user.click(await within(dialog).findByRole('button', { name: 'Encerrar' }));
  return dialog;
}

/** "Reabrir evento {nome}" of a row, then "Reabrir". */
async function reopenFromList(user: UserEvent, name: string) {
  await user.click(screen.getByRole('button', { name: `Reabrir evento ${name}` }));
  const dialog = await screen.findByRole('dialog', { name: 'Reabrir evento' });
  await user.click(within(dialog).getByRole('button', { name: 'Reabrir' }));
  return dialog;
}

async function openExamDay() {
  const rendered = await renderApp({ route: EXAM_DAY_ROUTE, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: 'Alunos do evento' });
  return rendered;
}

function picker(): HTMLSelectElement {
  return screen.getByRole<HTMLSelectElement>('combobox', { name: 'Evento' });
}

function pickedLabel(): string {
  return picker().selectedOptions[0]?.textContent.trim() ?? '';
}

describe('regressão #221: a janela de Encerrar/Reabrir envia só a situação (§ 6.3, § 6.5, RN016)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('pela lista de Eventos (§ 6.5)', () => {
    beforeEach(() => {
      installApi();
    });

    it('rn016 encerrar um evento aberto: o corpo do PUT é exatamente { status: "CLOSED" }, sem name', async () => {
      const { user } = await openEvents();
      const requests = recordRequests();
      await closeFromList(user, OPEN_NAME);
      await dialogGone();

      expect(puts(requests)).toEqual([
        { method: 'PUT', url: `${EVENTS_URL}/${OPEN}`, body: { status: 'CLOSED' } },
      ]);
      expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'CLOSED' });
      expect(screen.getByRole('status')).toHaveTextContent('Evento encerrado.');
    });

    it('rn016 reabrir um evento encerrado: o corpo do PUT é exatamente { status: "OPEN" }, sem name', async () => {
      const { user } = await openEvents();
      const requests = recordRequests();
      await reopenFromList(user, CLOSED_NAME);
      await dialogGone();

      expect(puts(requests)).toEqual([
        { method: 'PUT', url: `${EVENTS_URL}/${CLOSED}`, body: { status: 'OPEN' } },
      ]);
      expect(stored(CLOSED)).toMatchObject({ name: CLOSED_NAME, status: 'OPEN' });
      expect(screen.getByRole('status')).toHaveTextContent('Evento reaberto.');
    });

    it('rn016 a nova tentativa depois do 409 "Outra alteração está em andamento. Tente de novo." também vai só com a situação', async () => {
      const { user } = await openEvents();
      server.use(
        http.put(
          `${EVENTS_URL}/:id`,
          () => HttpResponse.json({ message: TRY_AGAIN }, { status: 409 }),
          { once: true },
        ),
      );
      const requests = recordRequests();
      const dialog = await closeFromList(user, OPEN_NAME);
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(TRY_AGAIN);

      await user.click(within(dialog).getByRole('button', { name: 'Encerrar' }));
      await dialogGone();

      expect(bodies(requests)).toEqual([{ status: 'CLOSED' }, { status: 'CLOSED' }]);
      expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'CLOSED' });
    });
  });

  describe('pelo "Encerrar evento" / "Reabrir evento" do Dia do exame (§ 6.3)', () => {
    beforeEach(() => {
      installApi({ includeShowcase: true });
      // Since #198 an open event with an exam in progress is not closed: Helena's is decided.
      decideInProgress(db);
    });

    it('rn016 encerrar e reabrir pela mesma janela: cada PUT vai só com a situação', async () => {
      const { user } = await openExamDay();
      const requests = recordRequests();

      await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
      const closing = await screen.findByRole('dialog', { name: 'Encerrar evento' });
      await user.click(await within(closing).findByRole('button', { name: 'Encerrar' }));
      await dialogGone();
      expect(await screen.findByRole('note')).toHaveTextContent('Evento encerrado');

      await user.click(await screen.findByRole('button', { name: `Reabrir evento ${OPEN_NAME}` }));
      const reopening = await screen.findByRole('dialog', { name: 'Reabrir evento' });
      await user.click(within(reopening).getByRole('button', { name: 'Reabrir' }));
      await dialogGone();

      expect(puts(requests)).toEqual([
        { method: 'PUT', url: `${EVENTS_URL}/${OPEN}`, body: { status: 'CLOSED' } },
        { method: 'PUT', url: `${EVENTS_URL}/${OPEN}`, body: { status: 'OPEN' } },
      ]);
      expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'OPEN' });
    });
  });

  describe('cenário do responsável: outro examinador renomeou o evento e a tela ainda mostra o nome antigo', () => {
    it('rn016 encerrar pela lista de Eventos e reler: o nome gravado e mostrado é o novo', async () => {
      installApi();
      const { user, queryClient } = await openEvents();

      // Examiner B renames the event; this screen did not read the list again.
      const b = await otherExaminer();
      await updateEvent(b, OPEN, { name: RENAMED_OPEN });
      expect(stored(OPEN).name).toBe(RENAMED_OPEN);
      expect(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` })).toBeVisible();

      const requests = recordRequests();
      await closeFromList(user, OPEN_NAME);
      await dialogGone();

      // Soft: the cause (the cached name sent) and the effect (the rename undone) both show up.
      expect.soft(bodies(requests)).toEqual([{ status: 'CLOSED' }]);
      expect(stored(OPEN), 'evento gravado depois de encerrar').toMatchObject({
        name: RENAMED_OPEN,
        status: 'CLOSED',
      });

      // Read again: the list shows the new name, closed.
      await queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true });
      await waitFor(() => {
        expect(tableRows()[0]).toEqual([
          RENAMED_OPEN,
          '21/11/2026',
          'Encerrado',
          'EditarReabrirExcluir',
        ]);
      });
    });

    it('rn016 reabrir pela lista de Eventos e reler: o nome gravado e mostrado é o novo', async () => {
      installApi();
      const { user, queryClient } = await openEvents();

      const b = await otherExaminer();
      await updateEvent(b, CLOSED, { name: RENAMED_CLOSED });
      expect(stored(CLOSED)).toMatchObject({ name: RENAMED_CLOSED, status: 'CLOSED' });
      expect(screen.getByRole('button', { name: `Reabrir evento ${CLOSED_NAME}` })).toBeVisible();

      const requests = recordRequests();
      await reopenFromList(user, CLOSED_NAME);
      await dialogGone();

      expect.soft(bodies(requests)).toEqual([{ status: 'OPEN' }]);
      expect(stored(CLOSED), 'evento gravado depois de reabrir').toMatchObject({
        name: RENAMED_CLOSED,
        status: 'OPEN',
      });

      await queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true });
      await waitFor(() => {
        expect(tableRows()[1]).toEqual([
          RENAMED_CLOSED,
          '01/03/2026',
          'Aberto',
          'EditarEncerrarExcluir',
        ]);
      });
    });

    it('rn016 encerrar pelo Dia do exame e reler: o nome gravado e mostrado no seletor é o novo', async () => {
      installApi({ includeShowcase: true });
      decideInProgress(db);
      const { user, queryClient } = await openExamDay();
      expect(pickedLabel()).toContain(OPEN_NAME);

      const b = await otherExaminer();
      await updateEvent(b, OPEN, { name: RENAMED_OPEN });

      const requests = recordRequests();
      await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
      await user.click(await within(dialog).findByRole('button', { name: 'Encerrar' }));
      await dialogGone();

      expect.soft(bodies(requests)).toEqual([{ status: 'CLOSED' }]);
      expect(stored(OPEN), 'evento gravado depois de encerrar').toMatchObject({
        name: RENAMED_OPEN,
        status: 'CLOSED',
      });

      await queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true });
      await waitFor(() => {
        expect(pickedLabel()).toBe(`${RENAMED_OPEN} · 21/11/2026 · Encerrado`);
      });
      expect(screen.getByRole('button', { name: `Reabrir evento ${RENAMED_OPEN}` })).toBeVisible();
    });
  });
});

describe('regressão #221: guardas (passam hoje e continuam passando)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('"Editar evento" continua mandando o nome (#212)', () => {
    beforeEach(() => {
      installApi();
    });

    it('guarda rn016: só renomear envia { name } exato, sem status', async () => {
      const { user } = await openEvents();
      const requests = recordRequests();
      const dialog = await openEdit(user, OPEN_NAME);
      await replaceText(user, field(dialog, /^Nome/), '  Exame de novembro  ');
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      await dialogGone();

      expect(puts(requests)).toEqual([
        { method: 'PUT', url: `${EVENTS_URL}/${OPEN}`, body: { name: 'Exame de novembro' } },
      ]);
      expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'OPEN' });
    });

    it('guarda rn016: mudar a situação no formulário envia { name, status }', async () => {
      const { user } = await openEvents();
      const requests = recordRequests();
      const dialog = await openEdit(user, CLOSED_NAME);
      await user.selectOptions(statusSelect(dialog), 'Aberto');
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      await dialogGone();

      expect(bodies(requests)).toEqual([{ name: CLOSED_NAME, status: 'OPEN' }]);
      expect(stored(CLOSED)).toMatchObject({ name: CLOSED_NAME, status: 'OPEN' });
    });
  });

  describe('encerrar com exames em andamento continua com as duas etapas do #211', () => {
    beforeEach(() => {
      installApi({ includeShowcase: true });
    });

    it('guarda rn016 rn020: primeira etapa sem PUT; a segunda manda só a lista ao POST /events/{id}/close, e a renomeação de outro examinador fica', async () => {
      const { user } = await openEvents();
      const b = await otherExaminer();
      await updateEvent(b, OPEN, { name: RENAMED_OPEN });

      const requests = recordRequests();
      const closings = recordClosings();
      const { dialog, confirm } = await secondStepWithList(user);
      expect(puts(requests), 'PUT na primeira etapa ou em "Encerrar mesmo assim"').toEqual([]);
      await user.click(confirm);
      await dialogGone();

      expect(closings).toEqual([{ url: CLOSE_URL, body: closingBody([HELENA]) }]);
      expect(puts(requests)).toEqual([]);
      expect(dialog).not.toBeInTheDocument();
      expect(stored(OPEN)).toMatchObject({ name: RENAMED_OPEN, status: 'CLOSED' });
      expect(screen.getByRole('status')).toHaveTextContent(
        'Evento encerrado. 1 presença removida.',
      );
    });

    it('guarda rn008a rn016: com exame em andamento, a primeira etapa mostra a recusa com "Cancelar" e "Encerrar mesmo assim", sem nenhum PUT', async () => {
      const { user } = await openEvents();
      const requests = recordRequests();
      await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
      await within(dialog).findByRole('button', { name: CLOSE_ANYWAY });

      expect(within(dialog).getByRole('alert')).toHaveTextContent(refusal(1));
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeEnabled();
      expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
      expect(puts(requests)).toEqual([]);
    });
  });

  describe('as recusas da janela continuam iguais', () => {
    it('guarda rn008a rn016: corrida, a contagem lê 0 e o PUT responde 409; a mensagem da API e só "Fechar"', async () => {
      installApi({ includeShowcase: true });
      // Helena's exam is still in progress in the API, but the dialog's count came without it.
      server.use(http.get(`${EVENTS_URL}/${OPEN}/exams`, () => HttpResponse.json([])));
      const { user } = await openEvents();
      const dialog = await closeFromList(user, OPEN_NAME);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível encerrar');
      expect(alert).toHaveTextContent(refusal(1));
      expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
      await waitFor(() => {
        expect(visibleClose(dialog), 'o foco em "Fechar"').toHaveFocus();
      });
      expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'OPEN' });
    });

    it.each([
      { status: 409, message: TRY_AGAIN, title: 'Não foi possível encerrar' },
      { status: 503, message: BUSY, title: 'Não foi possível encerrar' },
      { status: 403, message: 'Esta área é dos examinadores', title: 'Sem permissão' },
    ])(
      'guarda rn016: $status "$message" fica na janela, com o título "$title", e nada muda',
      async ({ status, message, title }) => {
        installApi();
        server.use(http.put(`${EVENTS_URL}/:id`, () => HttpResponse.json({ message }, { status })));
        const { user } = await openEvents();
        const dialog = await closeFromList(user, OPEN_NAME);

        const alert = await within(dialog).findByRole('alert');
        expect(alert).toHaveTextContent(title);
        expect(alert).toHaveTextContent(message);
        expect(screen.getByRole('dialog', { name: 'Encerrar evento' })).toBeInTheDocument();
        expect(within(dialog).getByRole('button', { name: 'Encerrar' })).toBeEnabled();
        expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'OPEN' });
      },
    );

    it('guarda rn016: 404 "Evento não encontrado" (outro examinador excluiu) fica na janela', async () => {
      installApi();
      const { user } = await openEvents();
      await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
      const confirm = await within(dialog).findByRole('button', { name: 'Encerrar' });
      // Another examiner deletes the event after the dialog counted its exams.
      db.events = db.events.filter((event) => event.id !== OPEN);
      await user.click(confirm);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível encerrar');
      expect(alert).toHaveTextContent('Evento não encontrado');
    });
  });
});
