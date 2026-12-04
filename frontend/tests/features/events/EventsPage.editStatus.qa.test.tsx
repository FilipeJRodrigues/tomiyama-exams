/**
 * Events screen (§ 6.5), the "Situação" of the edit form under races (RN016, #212), QA of the
 * fix: the `PUT /events/{id}` carries the status only when the examiner changed it from the one
 * the dialog loaded (`editor.event`, the row's event when the dialog opened), never the list read
 * again with the dialog open. Here, the corners the regression file does not cover: the mirror
 * with the list read again, a change of status that the other examiner made the same, a 409
 * followed by a closing elsewhere and the choice of the loaded status again, a new opening with
 * the list not yet read again, the phone layout (cards) and a change of user (401 → login →
 * another examiner).
 */
import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApiClient, type ApiClient } from '../../../src/api/client';
import { closeEventRemoving, queryKeys, updateEvent } from '../../../src/api/queries';
import type { ExamEvent } from '../../../src/api/types';
import { createMockAuth } from '../../../src/auth/mockAuth';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import {
  EVENTS_URL,
  ROUTE,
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
} from './helpers';

/** "Exame novembro/2026", 21/11/2026, open (first row). */
const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
/** "Exame março/2026", 01/03/2026, closed (second row). */
const CLOSED = MOCK_EVENT_IDS.closed;
const CLOSED_NAME = 'Exame março/2026';

const REFUSAL_ONE =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.';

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

/** Another examiner, with a session of their own, on the same simulated API. */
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

function save(dialog: HTMLElement) {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

async function renameAndSave(user: UserEvent, dialog: HTMLElement, name: string) {
  await replaceText(user, field(dialog, /^Nome/), name);
  await user.click(save(dialog));
}

describe('events screen, the status of the edit form under races (QA #212)', () => {
  beforeEach(() => {
    installApi();
  });

  it('rn016 espelho com a lista relida: B reabriu, a lista já mostra "Aberto", a janela continua "Encerrado"; A só renomeia: PUT sem status, continua aberto', async () => {
    const { user, queryClient } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);

    const b = await otherExaminer();
    await updateEvent(b, CLOSED, { name: CLOSED_NAME, status: 'OPEN' });
    await queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true });
    const listed = queryClient.getQueryData<ExamEvent[]>(queryKeys.events);
    expect(listed?.find((event) => event.id === CLOSED)?.status).toBe('OPEN');
    // The form does not follow the list: it shows what it loaded.
    expect(statusSelect(dialog)).toHaveDisplayValue('Encerrado');

    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Exame de março');
    await dialogGone();

    expect(puts(requests).map((request) => request.body)).toEqual([{ name: 'Exame de março' }]);
    expect(stored(CLOSED)).toMatchObject({ name: 'Exame de março', status: 'OPEN' });
    expect(tableRows()[1]?.slice(0, 3)).toEqual(['Exame de março', '01/03/2026', 'Aberto']);
  });

  it('rn016 A escolhe "Encerrado" e B encerra antes do Salvar: o PUT leva CLOSED (mudou em relação ao carregado), 200 e continua encerrado', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);
    await user.selectOptions(statusSelect(dialog), 'Encerrado');

    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });

    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Exame de novembro');
    await dialogGone();

    expect(puts(requests).map((request) => request.body)).toEqual([
      { name: 'Exame de novembro', status: 'CLOSED' },
    ]);
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
    expect(screen.getByRole('status')).toHaveTextContent('Evento salvo.');
  });

  it('rn016 409 de exames em andamento, B encerra removendo as presenças, A volta para "Aberto" e salva: PUT sem status, o evento continua encerrado e a lista mostra "Encerrado"', async () => {
    installApi({ includeShowcase: true });
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    await replaceText(user, field(dialog, /^Nome/), 'Exame de novembro');
    await user.selectOptions(statusSelect(dialog), 'Encerrado');
    await user.click(save(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(REFUSAL_ONE);

    // B: "Encerrar evento" → "Encerrar mesmo assim" (#211).
    const pending = db.exams.filter(
      (exam) => exam.event_id === OPEN && exam.status === 'IN_PROGRESS',
    );
    const b = await otherExaminer();
    await closeEventRemoving(b, OPEN, {
      remove_attendance_of: pending.map((exam) => ({
        student_id: exam.student_id,
        exam_id: exam.id,
      })),
    });
    expect(stored(OPEN).status).toBe('CLOSED');

    // A gives up closing: back to the loaded "Aberto", which counts as not changed.
    await user.selectOptions(statusSelect(dialog), 'Aberto');
    await user.click(save(dialog));
    await dialogGone();

    expect(puts(requests).map((request) => request.body)).toEqual([
      { name: 'Exame de novembro', status: 'CLOSED' },
      { name: 'Exame de novembro' },
    ]);
    // The decision of 2026-12-03: what B left stays. The list shows the stored status.
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
    expect(screen.getByRole('status')).toHaveTextContent('Evento salvo.');
    expect(tableRows()[0]).toEqual([
      'Exame de novembro',
      '21/11/2026',
      'Encerrado',
      'EditarReabrirExcluir',
    ]);
  });

  it('rn016 cancelar e abrir de novo antes de a lista ser relida carrega a situação da lista ("Aberto"); renomear não reabre o que B encerrou', async () => {
    const { user } = await openEvents();
    const first = await openEdit(user, OPEN_NAME);
    await user.click(within(first).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();

    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });
    // The list on the screen is still the old one.
    expect(tableRows()[0]?.[2]).toBe('Aberto');

    const requests = recordRequests();
    const second = await openEdit(user, OPEN_NAME);
    expect(statusSelect(second)).toHaveDisplayValue('Aberto');
    await renameAndSave(user, second, 'Exame de novembro');
    await dialogGone();

    expect(puts(requests).map((request) => request.body)).toEqual([{ name: 'Exame de novembro' }]);
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
    expect(tableRows()[0]?.[2]).toBe('Encerrado');
  });

  it('rn016 abrir de novo depois de a lista ser relida carrega "Encerrado"; não mexer na situação também vai sem status', async () => {
    const { user, queryClient } = await openEvents();
    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });
    await queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true });
    await waitFor(() => {
      expect(tableRows()[0]?.[2]).toBe('Encerrado');
    });

    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    expect(statusSelect(dialog)).toHaveDisplayValue('Encerrado');
    await renameAndSave(user, dialog, 'Exame de novembro');
    await dialogGone();

    expect(puts(requests).map((request) => request.body)).toEqual([{ name: 'Exame de novembro' }]);
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
  });

  it('rn016 no celular (cartões, janela em tela cheia), B encerrou; A só renomeia: PUT sem status, continua encerrado', async () => {
    setViewportWidth(390);
    const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('list', { name: 'Eventos' });
    expect(screen.queryByRole('table', { name: 'Eventos' })).not.toBeInTheDocument();
    const dialog = await openEdit(user, OPEN_NAME);

    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });

    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Exame de novembro');
    await dialogGone();

    expect(puts(requests).map((request) => request.body)).toEqual([{ name: 'Exame de novembro' }]);
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
  });

  it('troca de usuário: 401 no Salvar leva ao login sem a janela; outro examinador entra e a nova abertura carrega a situação gravada, sem status no PUT', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);

    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });

    server.use(
      http.put(
        `${EVENTS_URL}/:id`,
        () => HttpResponse.json({ message: 'Unauthorized' }, { status: 401 }),
        { once: true },
      ),
    );
    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Nome que não chega');
    await screen.findByRole('heading', { level: 1, name: 'Entrar' });
    expect(screen.queryByRole('dialog', { name: 'Editar evento' })).not.toBeInTheDocument();
    expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'CLOSED' });

    // Another examiner signs in on the same browser and goes back to the events.
    await user.type(await screen.findByLabelText(/^E-mail/), 'examinador-c@example.com');
    await user.type(screen.getByLabelText(/^Senha/), 'senha-teste');
    await user.click(screen.getByRole('button', { name: 'Entrar' }));
    await screen.findByRole('table', { name: 'Eventos' });
    await waitFor(() => {
      expect(tableRows()[0]?.[2]).toBe('Encerrado');
    });

    const again = await openEdit(user, OPEN_NAME);
    expect(field(again, /^Nome/)).toHaveValue(OPEN_NAME);
    expect(statusSelect(again)).toHaveDisplayValue('Encerrado');
    await renameAndSave(user, again, 'Exame de novembro');
    await dialogGone();

    expect(puts(requests).map((request) => request.body)).toEqual([
      { name: 'Nome que não chega' },
      { name: 'Exame de novembro' },
    ]);
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
  });

  it('envio duplo: dois cliques em "Salvar" com só o nome mudado fazem um PUT só, sem status', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);
    const requests = recordRequests();
    await replaceText(user, field(dialog, /^Nome/), 'Exame de março');
    await user.dblClick(save(dialog));
    await dialogGone();

    expect(puts(requests).map((request) => request.body)).toEqual([{ name: 'Exame de março' }]);
    expect(stored(CLOSED)).toMatchObject({ name: 'Exame de março', status: 'CLOSED' });
  });
});
