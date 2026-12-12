/**
 * "Encerrar" / "Reabrir" after another examiner renamed the event (§ 6.3, § 6.5, RN016, #221),
 * beyond `tests/regression/221-*`: what the screen shows right after the 200, without reading
 * the list again (the answer carries the name the API read, laid over the list by
 * `overlayRecentEventWrites`), a late `GET /events` (eventually consistent `Scan`) with the old
 * name and status, "Editar evento" opened after the change, the focus on the renamed button, and
 * the new try after a network failure or a 409, on both screens (QA of card #221).
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApiClient, type ApiClient } from '../../../src/api/client';
import { queryKeys, updateEvent } from '../../../src/api/queries';
import type { ExamEvent } from '../../../src/api/types';
import { createMockAuth } from '../../../src/auth/mockAuth';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import {
  EVENTS_URL,
  decideInProgress,
  dialogGone,
  field,
  makeEvent,
  openEdit,
  openEvents,
  recordRequests,
  statusSelect,
  tableRows,
  writes,
} from './helpers';

const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
const CLOSED = MOCK_EVENT_IDS.closed;
const CLOSED_NAME = 'Exame março/2026';
const RENAMED_OPEN = 'Exame de Verão 2027';
const RENAMED_CLOSED = 'Exame de março (turma da tarde)';
/** An event another examiner created, that a later read of the list brings. */
const EXTRA = '5e1b7c2a-3d4f-4a6b-8c9d-0e1f2a3b4c0e';
const EXTRA_NAME = 'Exame extra de novembro/2025';
const TRY_AGAIN = 'Outra alteração está em andamento. Tente de novo.';
const EXAM_DAY_ROUTE = '/dia-do-exame';

let db: MockDb;

function stored(id: string): ExamEvent {
  const event = db.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

function installApi(options: { includeShowcase?: boolean } = {}) {
  db = createMockDb(options);
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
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

/** The events as they are now: what a late `Scan` keeps answering after the next writes. */
function snapshot(): ExamEvent[] {
  return db.events.map((event) => ({ ...event }));
}

/** `GET /events` answers `items` from now on, as a `Scan` that did not see the last writes. */
function lateScan(items: readonly ExamEvent[]) {
  server.use(http.get(EVENTS_URL, () => HttpResponse.json(items)));
}

function bodies(requests: Parameters<typeof writes>[0]): unknown[] {
  return writes(requests).map((request) => request.body);
}

async function closeFromList(user: UserEvent, name: string) {
  await user.click(screen.getByRole('button', { name: `Encerrar evento ${name}` }));
  const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
  await user.click(await within(dialog).findByRole('button', { name: 'Encerrar' }));
  return dialog;
}

async function openExamDay(route = EXAM_DAY_ROUTE) {
  const rendered = await renderApp({ route, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: 'Alunos do evento' });
  return rendered;
}

function picker(): HTMLSelectElement {
  return screen.getByRole<HTMLSelectElement>('combobox', { name: 'Evento' });
}

function pickedLabel(): string {
  return picker().selectedOptions[0]?.textContent.trim() ?? '';
}

function optionLabels(): string[] {
  return Array.from(picker().options).map((option) => option.textContent.trim());
}

describe('QA #221: lista de Eventos depois de encerrar ou reabrir o evento renomeado por outro examinador (§ 6.5)', () => {
  beforeEach(() => {
    installApi();
  });

  it('rn016 encerrar: sem reler a lista, a linha já mostra o nome novo, encerrado, e o foco fica no "Reabrir" dela', async () => {
    const { user } = await openEvents();
    await updateEvent(await otherExaminer(), OPEN, { name: RENAMED_OPEN });
    // The reloads after the change answer the old name (a late `Scan`): only the answer of the
    // PUT brings the new one.
    lateScan(
      snapshot().map((event) => (event.id === OPEN ? { ...event, name: OPEN_NAME } : event)),
    );
    expect(tableRows()[0]?.[0]).toBe(OPEN_NAME);

    const requests = recordRequests();
    await closeFromList(user, OPEN_NAME);
    await dialogGone();

    expect(bodies(requests)).toStrictEqual([{ status: 'CLOSED' }]);
    expect(screen.getByRole('status')).toHaveTextContent('Evento encerrado.');
    expect(tableRows()[0]).toEqual([
      RENAMED_OPEN,
      '21/11/2026',
      'Encerrado',
      'EditarReabrirExcluir',
    ]);
    expect(screen.getByRole('button', { name: `Reabrir evento ${RENAMED_OPEN}` })).toHaveFocus();
    expect(stored(OPEN)).toMatchObject({ name: RENAMED_OPEN, status: 'CLOSED' });
  });

  it('rn016 encerrar: um GET /events atrasado, com o nome antigo e aberto, não desfaz o nome novo nem a situação', async () => {
    const { user, queryClient } = await openEvents();
    const before = snapshot();
    await updateEvent(await otherExaminer(), OPEN, { name: RENAMED_OPEN });

    await closeFromList(user, OPEN_NAME);
    await dialogGone();
    // The late read does not see the rename nor the closing, but brings an event created by
    // another examiner: its row on the screen proves the late read was drawn.
    lateScan([...before, makeEvent(EXTRA, { name: EXTRA_NAME, exam_date: '2025-11-01' })]);
    await act(() => queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true }));

    await waitFor(() => {
      expect(tableRows()).toHaveLength(3);
    });
    expect(tableRows().map((cells) => cells.slice(0, 3))).toEqual([
      [RENAMED_OPEN, '21/11/2026', 'Encerrado'],
      [CLOSED_NAME, '01/03/2026', 'Encerrado'],
      [EXTRA_NAME, '01/11/2025', 'Aberto'],
    ]);
    expect(screen.getByRole('button', { name: `Reabrir evento ${RENAMED_OPEN}` })).toBeVisible();
  });

  it('rn016 "Editar evento" depois de encerrar abre com o nome novo e "Encerrado"; salvar sem mudar envia { name: novo } e não volta o nome antigo', async () => {
    const { user } = await openEvents();
    await updateEvent(await otherExaminer(), OPEN, { name: RENAMED_OPEN });
    await closeFromList(user, OPEN_NAME);
    await dialogGone();

    const requests = recordRequests();
    const edit = await openEdit(user, RENAMED_OPEN);
    expect(field(edit, /^Nome/).value).toBe(RENAMED_OPEN);
    expect(statusSelect(edit).value).toBe('CLOSED');
    await user.click(within(edit).getByRole('button', { name: 'Salvar' }));
    await dialogGone();

    expect(writes(requests)).toStrictEqual([
      { method: 'PUT', url: `${EVENTS_URL}/${OPEN}`, body: { name: RENAMED_OPEN } },
    ]);
    expect(stored(OPEN)).toMatchObject({ name: RENAMED_OPEN, status: 'CLOSED' });
  });

  it('rn016 reabrir: a linha mostra o nome novo, aberta, e o foco fica no "Encerrar" dela', async () => {
    const { user } = await openEvents();
    await updateEvent(await otherExaminer(), CLOSED, { name: RENAMED_CLOSED });

    const requests = recordRequests();
    await user.click(screen.getByRole('button', { name: `Reabrir evento ${CLOSED_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Reabrir evento' });
    // The question still names the event as this screen read it.
    expect(dialog).toHaveTextContent(`Reabrir o evento “${CLOSED_NAME}” (01/03/2026)?`);
    await user.click(within(dialog).getByRole('button', { name: 'Reabrir' }));
    await dialogGone();

    expect(bodies(requests)).toStrictEqual([{ status: 'OPEN' }]);
    expect(tableRows()[1]).toEqual([
      RENAMED_CLOSED,
      '01/03/2026',
      'Aberto',
      'EditarEncerrarExcluir',
    ]);
    expect(screen.getByRole('button', { name: `Encerrar evento ${RENAMED_CLOSED}` })).toHaveFocus();
    expect(stored(CLOSED)).toMatchObject({ name: RENAMED_CLOSED, status: 'OPEN' });
  });

  it('rn016 a nova tentativa depois de uma falha de rede também vai só com a situação, e o nome novo fica', async () => {
    const { user } = await openEvents();
    await updateEvent(await otherExaminer(), OPEN, { name: RENAMED_OPEN });
    server.use(http.put(`${EVENTS_URL}/:id`, () => HttpResponse.error(), { once: true }));

    const requests = recordRequests();
    const dialog = await closeFromList(user, OPEN_NAME);
    await within(dialog).findByRole('alert');
    await user.click(within(dialog).getByRole('button', { name: 'Encerrar' }));
    await dialogGone();

    expect(bodies(requests)).toStrictEqual([{ status: 'CLOSED' }, { status: 'CLOSED' }]);
    expect(stored(OPEN)).toMatchObject({ name: RENAMED_OPEN, status: 'CLOSED' });
  });
});

describe('QA #221: Dia do exame depois de encerrar ou reabrir o evento renomeado por outro examinador (§ 6.3)', () => {
  beforeEach(() => {
    installApi({ includeShowcase: true });
    decideInProgress(db);
  });

  it('rn016 encerrar: sem reler, o seletor já mostra o nome novo, encerrado, e o foco fica no "Reabrir evento" com o nome novo; um GET /events atrasado não desfaz', async () => {
    const { user, queryClient } = await openExamDay();
    const before = snapshot();
    await updateEvent(await otherExaminer(), OPEN, { name: RENAMED_OPEN });
    lateScan(before);

    const requests = recordRequests();
    await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    await user.click(await within(dialog).findByRole('button', { name: 'Encerrar' }));
    await dialogGone();

    expect(bodies(requests)).toStrictEqual([{ status: 'CLOSED' }]);
    expect(pickedLabel()).toBe(`${RENAMED_OPEN} · 21/11/2026 · Encerrado`);
    expect(screen.getByRole('button', { name: `Reabrir evento ${RENAMED_OPEN}` })).toHaveFocus();
    expect(screen.getByRole('note')).toHaveTextContent('Evento encerrado');

    // A late read without the rename nor the closing, with another examiner's new event: its
    // option in the picker proves the late read was drawn.
    lateScan([...before, makeEvent(EXTRA, { name: EXTRA_NAME, exam_date: '2025-11-01' })]);
    await act(() => queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true }));
    await waitFor(() => {
      expect(optionLabels().some((label) => label.startsWith(EXTRA_NAME))).toBe(true);
    });
    expect(pickedLabel()).toBe(`${RENAMED_OPEN} · 21/11/2026 · Encerrado`);
    expect(screen.getByRole('button', { name: `Reabrir evento ${RENAMED_OPEN}` })).toBeVisible();
    expect(stored(OPEN)).toMatchObject({ name: RENAMED_OPEN, status: 'CLOSED' });
  });

  it('rn016 reabrir: o seletor mostra o nome novo, aberto', async () => {
    const { user } = await openExamDay(`${EXAM_DAY_ROUTE}?evento=${CLOSED}`);
    await updateEvent(await otherExaminer(), CLOSED, { name: RENAMED_CLOSED });

    const requests = recordRequests();
    await user.click(screen.getByRole('button', { name: `Reabrir evento ${CLOSED_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Reabrir evento' });
    await user.click(within(dialog).getByRole('button', { name: 'Reabrir' }));
    await dialogGone();

    expect(bodies(requests)).toStrictEqual([{ status: 'OPEN' }]);
    expect(pickedLabel()).toBe(`${RENAMED_CLOSED} · 01/03/2026 · Aberto`);
    expect(screen.getByRole('button', { name: `Encerrar evento ${RENAMED_CLOSED}` })).toHaveFocus();
    expect(stored(CLOSED)).toMatchObject({ name: RENAMED_CLOSED, status: 'OPEN' });
  });

  it('rn016 a nova tentativa depois do 409 "Outra alteração está em andamento. Tente de novo." vai só com a situação', async () => {
    const { user } = await openExamDay();
    await updateEvent(await otherExaminer(), OPEN, { name: RENAMED_OPEN });
    server.use(
      http.put(
        `${EVENTS_URL}/:id`,
        () => HttpResponse.json({ message: TRY_AGAIN }, { status: 409 }),
        { once: true },
      ),
    );

    const requests = recordRequests();
    await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    await user.click(await within(dialog).findByRole('button', { name: 'Encerrar' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(TRY_AGAIN);
    await user.click(within(dialog).getByRole('button', { name: 'Encerrar' }));
    await dialogGone();

    expect(bodies(requests)).toStrictEqual([{ status: 'CLOSED' }, { status: 'CLOSED' }]);
    expect(stored(OPEN)).toMatchObject({ name: RENAMED_OPEN, status: 'CLOSED' });
  });
});
