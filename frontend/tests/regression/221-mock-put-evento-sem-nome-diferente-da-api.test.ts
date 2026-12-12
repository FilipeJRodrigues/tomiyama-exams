/**
 * Erro (card #221, RN016): o `PUT /events/{id}` da API simulada (`applyEventUpdate` em
 * `src/mocks/handlers.ts`) ainda exige o `name` (`requiredStr`): um pedido sem nome, ou com
 * `name: null`, responde 400 "Campo obrigatório: Nome". A API real aceita esse pedido desde o
 * PR #228 (decisão do responsável de 2026-12-11, `backend/README.md`, "Nome opcional no
 * `PUT /events/{id}`"), e é com ele que a janela de Encerrar/Reabrir corrigida encerra e reabre
 * sem desfazer a renomeação feita por outro examinador. Com o simulador assim, o `npm run dev` e os
 * testes que usam o simulador recusam o encerramento e a reabertura.
 * Esperado (como `update_event` e `edits_name` em `domain/events.py`):
 * - `name` ausente ou `null`: o nome gravado é mantido (o mais novo, se outro examinador renomeou)
 *   e a resposta é o evento como o pedido o montou, com esse nome; `{}` responde 200 e deixa o
 *   evento como está;
 * - sem `name`, os outros campos são conferidos na mesma ordem (`status` inválido → 400 "Situação:
 *   valor inválido"; outra data → 400 "A data do evento não pode ser alterada"), e o 409 de
 *   encerrar com exames em andamento (#198) continua;
 * - `name` presente continua conferido e gravado: vazio ou só espaços → 400 "Campo obrigatório:
 *   Nome"; acima de 80 caracteres → 400 "Nome: máximo de 80 caracteres"; de outro tipo → 400
 *   "Nome: valor inválido".
 * Os casos marcados "guarda" passam hoje e não podem quebrar com a correção.
 * Issue: #221
 */
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, createApiClient, type ApiClient } from '../../src/api/client';
import { queryKeys, updateEvent } from '../../src/api/queries';
import type { ExamEvent } from '../../src/api/types';
import { createMockAuth } from '../../src/auth/mockAuth';
import type { Role } from '../../src/auth/types';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { CLOSING_FAKE_CLOCK, refusal } from '../features/events/closingHelpers';
import { dialogGone, openEvents, tableRows } from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';

/** "Exame novembro/2026", 21/11/2026, open. */
const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
/** "Exame março/2026", 01/03/2026, closed. */
const CLOSED = MOCK_EVENT_IDS.closed;
const CLOSED_NAME = 'Exame março/2026';
const RENAMED = 'Exame de Verão 2027';

let db: MockDb;

function installApi(options: { includeShowcase?: boolean } = {}) {
  db = createMockDb(options);
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
}

function stored(id: string): ExamEvent {
  const event = db.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

async function apiAs(role: Role, email = `${role}@example.com`): Promise<ApiClient> {
  const auth = createMockAuth(null);
  await auth.signIn({ email, password: 'senha-teste', role });
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
}

/**
 * `PUT /events/{id}` with any body (the typed helper would not build some of them): the status
 * and the event, or the status and the API's message, so a refusal shows up in the diff.
 */
async function send(api: ApiClient, id: string, body: unknown): Promise<[number, unknown]> {
  try {
    return [200, await api.put<ExamEvent>(`/events/${id}`, body)];
  } catch (error) {
    if (error instanceof ApiError) return [error.status, error.message];
    throw error;
  }
}

describe('regressão #221: o PUT /events/{id} do simulador sem name segue a API (RN016)', () => {
  beforeEach(() => {
    installApi();
  });

  it('rn016 só { status: "CLOSED" }: 200, o nome gravado fica e a resposta traz esse nome', async () => {
    const api = await apiAs('examiner');
    const before = stored(OPEN);
    expect(await send(api, OPEN, { status: 'CLOSED' })).toEqual([
      200,
      expect.objectContaining({
        id: OPEN,
        name: OPEN_NAME,
        status: 'CLOSED',
        exam_date: '2026-11-21',
      }),
    ]);
    expect(stored(OPEN)).toMatchObject({
      name: OPEN_NAME,
      status: 'CLOSED',
      created_at: before.created_at,
    });
  });

  it('rn016 { name: null, status: "OPEN" }: 200, reabre e o nome gravado fica', async () => {
    const api = await apiAs('examiner');
    expect(await send(api, CLOSED, { name: null, status: 'OPEN' })).toEqual([
      200,
      expect.objectContaining({ name: CLOSED_NAME, status: 'OPEN' }),
    ]);
    expect(stored(CLOSED)).toMatchObject({ name: CLOSED_NAME, status: 'OPEN' });
  });

  it('rn016 {}: 200 e o evento como está (nome, situação e data)', async () => {
    const api = await apiAs('examiner');
    const before = stored(CLOSED);
    expect(await send(api, CLOSED, {})).toEqual([
      200,
      expect.objectContaining({
        name: before.name,
        status: before.status,
        exam_date: before.exam_date,
        created_at: before.created_at,
      }),
    ]);
    expect(stored(CLOSED)).toMatchObject({ name: CLOSED_NAME, status: 'CLOSED' });
  });

  it('rn016 sem name e com a mesma data reenviada: 200, nada muda além da situação', async () => {
    const api = await apiAs('examiner');
    expect(await send(api, OPEN, { exam_date: '2026-11-21', status: 'CLOSED' })).toEqual([
      200,
      expect.objectContaining({ name: OPEN_NAME, status: 'CLOSED', exam_date: '2026-11-21' }),
    ]);
  });

  it('rn016 outro examinador renomeou; encerrar só com a situação mantém o nome novo', async () => {
    const b = await apiAs('examiner', 'examinador-b@example.com');
    await updateEvent(b, OPEN, { name: RENAMED });
    const a = await apiAs('examiner', 'examinador-a@example.com');

    expect(await send(a, OPEN, { status: 'CLOSED' })).toEqual([
      200,
      expect.objectContaining({ name: RENAMED, status: 'CLOSED' }),
    ]);
    expect(stored(OPEN)).toMatchObject({ name: RENAMED, status: 'CLOSED' });
  });

  it('rn016 sem name, a ordem das recusas segue a API: situação, depois a data', async () => {
    const api = await apiAs('examiner');
    const cases: [unknown, string][] = [
      [{ status: 'x', exam_date: '2000-01-01' }, 'Situação: valor inválido'],
      [{ name: null, status: '' }, 'Situação: valor inválido'],
      [{ exam_date: '2000-01-01' }, 'A data do evento não pode ser alterada'],
      [
        { name: null, status: 'CLOSED', exam_date: '2026-11-22' },
        'A data do evento não pode ser alterada',
      ],
    ];
    for (const [body, message] of cases) {
      expect(await send(api, OPEN, body), JSON.stringify(body)).toEqual([400, message]);
    }
    expect(stored(OPEN)).toMatchObject({
      name: OPEN_NAME,
      status: 'OPEN',
      exam_date: '2026-11-21',
    });
  });

  it('rn008a rn016 sem name, encerrar com exame em andamento continua 409 e nada é gravado', async () => {
    installApi({ includeShowcase: true });
    const api = await apiAs('examiner');
    expect(await send(api, OPEN, { status: 'CLOSED' })).toEqual([409, refusal(1)]);
    expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'OPEN' });
  });

  it('guarda rn016: name "" responde 400 "Campo obrigatório: Nome", como a API, e nada é gravado', async () => {
    const api = await apiAs('examiner');
    expect(await send(api, OPEN, { name: '', status: 'CLOSED' })).toEqual([
      400,
      'Campo obrigatório: Nome',
    ]);
    expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'OPEN' });
  });

  it('guarda rn016: name presente continua conferido antes da situação, com as mensagens da API', async () => {
    const api = await apiAs('examiner');
    const cases: [unknown, string][] = [
      [{ name: '   ' }, 'Campo obrigatório: Nome'],
      [{ name: '', status: 'x' }, 'Campo obrigatório: Nome'],
      [{ name: 5 }, 'Nome: valor inválido'],
      [{ name: [] }, 'Nome: valor inválido'],
      [{ name: false }, 'Nome: valor inválido'],
      [{ name: 'x'.repeat(81) }, 'Nome: máximo de 80 caracteres'],
    ];
    for (const [body, message] of cases) {
      expect(await send(api, OPEN, body), JSON.stringify(body)).toEqual([400, message]);
    }
    expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'OPEN' });
  });

  it('guarda rn016: name presente é gravado (sem espaços nas pontas), mesmo depois da renomeação de outro examinador', async () => {
    const b = await apiAs('examiner', 'examinador-b@example.com');
    await updateEvent(b, OPEN, { name: RENAMED });
    const api = await apiAs('examiner');
    expect(await send(api, OPEN, { name: '  Exame de novembro  ', status: 'CLOSED' })).toEqual([
      200,
      expect.objectContaining({ name: 'Exame de novembro', status: 'CLOSED' }),
    ]);
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
  });

  it('guarda rn016: sem name, 404 para evento inexistente e 403 para o responsável, antes do corpo', async () => {
    const examiner = await apiAs('examiner');
    expect(await send(examiner, 'nao-existe', { status: 'CLOSED' })).toEqual([
      404,
      'Evento não encontrado',
    ]);
    const guardian = await apiAs('guardian');
    expect(await send(guardian, OPEN, { status: 'CLOSED' })).toEqual([
      403,
      'Esta área é dos examinadores',
    ]);
    expect(stored(OPEN).status).toBe('OPEN');
  });
});

describe('regressão #221: a tela com o simulador (o que o `npm run dev` mostra)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    installApi();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn016 outro examinador renomeou; encerrar pela lista de Eventos e reler mostra o nome novo, encerrado', async () => {
    // Needs both halves of the fix: the window sends only the status and the simulator keeps
    // the name (before, the window wrote the old name; with only the window fixed, a 400).
    const { user, queryClient } = await openEvents();
    const b = await apiAs('examiner', 'examinador-b@example.com');
    await updateEvent(b, OPEN, { name: RENAMED });

    await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    await user.click(await within(dialog).findByRole('button', { name: 'Encerrar' }));
    await dialogGone();

    expect(stored(OPEN), 'evento gravado depois de encerrar').toMatchObject({
      name: RENAMED,
      status: 'CLOSED',
    });
    await queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true });
    await waitFor(() => {
      expect(tableRows()[0]).toEqual([RENAMED, '21/11/2026', 'Encerrado', 'EditarReabrirExcluir']);
    });
  });
});
