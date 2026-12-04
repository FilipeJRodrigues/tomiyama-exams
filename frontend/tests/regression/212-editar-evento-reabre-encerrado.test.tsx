/**
 * Erro (card #212, RN016): o formulário "Editar evento" da tela de Eventos (§ 6.5) sempre envia
 * no `PUT /events/{id}` a situação carregada quando a janela abriu (`updateInputOf` →
 * `{ name, status }`), mesmo quando o examinador não mexeu no campo "Situação". O examinador A abre
 * "Editar evento" com o evento aberto; o examinador B encerra o evento (pela lista de Eventos, pelo
 * Dia do exame ou com "Encerrar e remover presenças", #211); A salva só um nome novo. O pedido
 * chega com `status: "OPEN"` sobre um evento `CLOSED`, que a API trata como reabertura de
 * propósito: 200, e o evento volta a aceitar presença e marcação sem ninguém querer. Repetir o
 * envio depois de um 409 "Outra alteração está em andamento. Tente de novo." com o mesmo formulário
 * também reabre. O espelho também acontece: com o formulário aberto num evento encerrado que B
 * reabriu, renomear envia `status: "CLOSED"` e encerra o evento de novo.
 * Esperado (decisão do responsável de 2026-12-03): o formulário só envia `status` quando o
 * examinador muda a situação em relação à que a janela carregou (não à da lista relida com a
 * janela aberta, que já pode trazer a situação nova). Sem mudar, o `PUT` vai sem `status` e a
 * API mantém a situação gravada (`_status` com o padrão do evento em `domain/events.py`; renomear
 * um evento encerrado mantém encerrado, `_keep_closed`, 200). Reabrir de propósito (carregou
 * "Encerrado", escolheu "Aberto") envia `status: "OPEN"`; encerrar pelo formulário (carregou
 * "Aberto", escolheu "Encerrado") envia `status: "CLOSED"`, com a recusa 409 de exames em
 * andamento aparecendo como hoje.
 * Os casos marcados "guarda" passam hoje e não podem quebrar com a correção.
 * Issue: #212
 *
 * A corrida é simulada com um segundo examinador, com sessão própria, pedindo à mesma API
 * simulada (`createHandlers`) entre a abertura do formulário e o "Salvar" de A; o 409 "Tente de
 * novo" da gravação condicionada da API (que o mock, sem concorrência real, não produz) vem de um
 * `server.use` que responde uma vez só.
 */
import { screen, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApiClient, type ApiClient } from '../../src/api/client';
import { closeEventRemoving, queryKeys, updateEvent } from '../../src/api/queries';
import type { EventUpdateInput, ExamEvent } from '../../src/api/types';
import { createMockAuth } from '../../src/auth/mockAuth';
import {
  eventValuesOf,
  updateInputOf,
  type EventFormValues,
} from '../../src/features/events/eventFormModel';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import {
  EVENTS_URL,
  dialogGone,
  field,
  makeEvent,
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

/** "Exame novembro/2026", 21/11/2026, open (first row). */
const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
/** "Exame março/2026", 01/03/2026, closed (second row). */
const CLOSED = MOCK_EVENT_IDS.closed;
const CLOSED_NAME = 'Exame março/2026';

const TRY_AGAIN = 'Outra alteração está em andamento. Tente de novo.';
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

/** Renames in the open "Editar evento" dialog, without touching "Situação", and saves. */
async function renameAndSave(user: UserEvent, dialog: HTMLElement, name: string) {
  await replaceText(user, field(dialog, /^Nome/), name);
  await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
}

describe('regressão #212: "Editar evento" reabre o evento que outro examinador encerrou', () => {
  beforeEach(() => {
    installApi();
  });

  it('rn016 B encerrou o evento (PUT) com o formulário de A aberto; A só renomeia: o PUT vai sem status e o evento continua encerrado', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);
    expect(statusSelect(dialog)).toHaveDisplayValue('Aberto');

    // Examiner B closes the event (the "Encerrar" of the list or of the exam day).
    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });
    expect(stored(OPEN).status).toBe('CLOSED');

    // From here on, only A's requests.
    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Exame de novembro');
    await dialogGone();

    // Soft: the cause (the status sent) and the effect (the event reopened) both show up.
    const [put] = puts(requests);
    expect(put?.url).toBe(`${EVENTS_URL}/${OPEN}`);
    expect(put?.body).toMatchObject({ name: 'Exame de novembro' });
    expect.soft(put?.body).not.toHaveProperty('status');
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
    expect(screen.getByRole('status')).toHaveTextContent('Evento salvo.');
    expect(tableRows()[0]).toEqual([
      'Exame de novembro',
      '21/11/2026',
      'Encerrado',
      'EditarReabrirExcluir',
    ]);
  });

  it('rn016 a lista atrás da janela é relida e já traz o evento encerrado; A não mexeu na situação ("Aberto"): o PUT vai sem status', async () => {
    // "Not changed" is against what the dialog loaded, not against the list read again
    // meanwhile: compared with the list, the "Aberto" still shown would look like a reopening.
    const { user, queryClient } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);

    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });
    await queryClient.refetchQueries({ queryKey: queryKeys.events, exact: true });
    const listed = queryClient.getQueryData<ExamEvent[]>(queryKeys.events);
    expect(listed?.find((event) => event.id === OPEN)?.status).toBe('CLOSED');
    expect(statusSelect(dialog)).toHaveDisplayValue('Aberto');

    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Exame de novembro');
    await dialogGone();

    const [put] = puts(requests);
    expect.soft(put?.body).not.toHaveProperty('status');
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
    expect(tableRows()[0]?.[2]).toBe('Encerrado');
  });

  it('rn016 B encerrou removendo as presenças pendentes (#211); A só renomeia: o evento não é reaberto', async () => {
    installApi({ includeShowcase: true });
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);

    // Examiner B: "Encerrar evento" → "Encerrar mesmo assim" → Helena's attendance removed.
    const pending = db.exams.filter(
      (exam) => exam.event_id === OPEN && exam.status === 'IN_PROGRESS',
    );
    expect(pending).toHaveLength(1);
    const b = await otherExaminer();
    const closing = await closeEventRemoving(b, OPEN, {
      remove_attendance_of: pending.map((exam) => ({
        student_id: exam.student_id,
        exam_id: exam.id,
      })),
    });
    expect([closing.event.status, closing.removed_count]).toEqual(['CLOSED', 1]);

    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Exame de novembro');
    await dialogGone();

    const [put] = puts(requests);
    expect.soft(put?.body).not.toHaveProperty('status');
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
    expect(tableRows()[0]?.[2]).toBe('Encerrado');
  });

  it('rn016 depois do 409 "Outra alteração está em andamento. Tente de novo.", salvar de novo com o mesmo formulário não reabre', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);

    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });

    // A's first PUT: the conditioned write of the API found the event closed by B in between
    // (#212), 409 and nothing saved. The second one reaches the simulated API.
    server.use(
      http.put(
        `${EVENTS_URL}/:id`,
        () => HttpResponse.json({ message: TRY_AGAIN }, { status: 409 }),
        { once: true },
      ),
    );
    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Exame de novembro');
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível salvar');
    expect(alert).toHaveTextContent(TRY_AGAIN);
    expect(stored(OPEN).status).toBe('CLOSED');

    // "Tente de novo": the same form, the same values, a second "Salvar".
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await dialogGone();

    const sent = puts(requests);
    expect(sent).toHaveLength(2);
    expect.soft(sent[0]?.body).not.toHaveProperty('status');
    expect.soft(sent[1]?.body).not.toHaveProperty('status');
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
    expect(tableRows()[0]?.[2]).toBe('Encerrado');
  });

  it('rn016 espelho: B reabriu o evento encerrado com o formulário de A aberto; A só renomeia: o PUT vai sem status e o evento continua aberto', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);
    expect(statusSelect(dialog)).toHaveDisplayValue('Encerrado');

    const b = await otherExaminer();
    await updateEvent(b, CLOSED, { name: CLOSED_NAME, status: 'OPEN' });

    const requests = recordRequests();
    await renameAndSave(user, dialog, 'Exame de março');
    await dialogGone();

    const [put] = puts(requests);
    expect(put?.body).toMatchObject({ name: 'Exame de março' });
    expect.soft(put?.body).not.toHaveProperty('status');
    expect(stored(CLOSED)).toMatchObject({ name: 'Exame de março', status: 'OPEN' });
    expect(tableRows()[1]).toEqual([
      'Exame de março',
      '01/03/2026',
      'Aberto',
      'EditarEncerrarExcluir',
    ]);
  });
});

describe('regressão #212: corpo do PUT montado pelo formulário (unidade)', () => {
  /**
   * The body of the `PUT` from the values being sent and the ones the form opened with
   * (`eventValuesOf` of the row's event): the contract of the fix. Typed with that signature so
   * the file compiles before the fix too, when `updateInputOf` takes the values alone (and
   * ignores the second argument).
   */
  const bodyOf: (values: EventFormValues, loaded: EventFormValues) => EventUpdateInput =
    updateInputOf;

  const openLoaded = eventValuesOf(makeEvent('a', { name: 'Exame', status: 'OPEN' }));
  const closedLoaded = eventValuesOf(makeEvent('b', { name: 'Exame', status: 'CLOSED' }));

  it('rn016 situação carregada "Aberto" e não mudada: só o nome, sem status', () => {
    const body = bodyOf({ ...openLoaded, name: ' Novo nome ' }, openLoaded);
    expect(body).toEqual({ name: 'Novo nome' });
  });

  it('rn016 situação carregada "Encerrado" e não mudada: só o nome, sem status', () => {
    const body = bodyOf({ ...closedLoaded, name: 'Novo nome' }, closedLoaded);
    expect(body).toEqual({ name: 'Novo nome' });
  });

  it('rn016 mudada e desfeita antes de salvar (Aberto → Encerrado → Aberto) conta como não mudada', () => {
    const changed = { ...openLoaded, status: 'CLOSED' as const };
    const undone = { ...changed, status: 'OPEN' as const };
    expect(bodyOf(undone, openLoaded)).not.toHaveProperty('status');
  });

  it('guarda: reabrir de propósito (carregou Encerrado, escolheu Aberto) envia status OPEN', () => {
    expect(bodyOf({ ...closedLoaded, status: 'OPEN' }, closedLoaded)).toEqual({
      name: 'Exame',
      status: 'OPEN',
    });
  });

  it('guarda: encerrar pelo formulário (carregou Aberto, escolheu Encerrado) envia status CLOSED', () => {
    expect(bodyOf({ ...openLoaded, name: ' Exame ', status: 'CLOSED' }, openLoaded)).toEqual({
      name: 'Exame',
      status: 'CLOSED',
    });
  });
});

describe('regressão #212: guardas da tela (passam hoje e continuam passando)', () => {
  beforeEach(() => {
    installApi();
  });

  it('guarda rn016: reabrir de propósito pelo formulário envia status OPEN e reabre', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CLOSED_NAME);
    await user.selectOptions(statusSelect(dialog), 'Aberto');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await dialogGone();

    const [put] = puts(requests);
    expect(put?.body).toMatchObject({ name: CLOSED_NAME, status: 'OPEN' });
    expect(stored(CLOSED).status).toBe('OPEN');
    expect(tableRows()[1]).toEqual([CLOSED_NAME, '01/03/2026', 'Aberto', 'EditarEncerrarExcluir']);
  });

  it('guarda rn016: reabrir de propósito continua reabrindo mesmo que B tenha encerrado de novo no meio', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);
    await user.selectOptions(statusSelect(dialog), 'Aberto');
    // B reopens and closes again before A saves: the event A loaded as closed is closed.
    const b = await otherExaminer();
    await updateEvent(b, CLOSED, { name: CLOSED_NAME, status: 'OPEN' });
    await updateEvent(b, CLOSED, { name: CLOSED_NAME, status: 'CLOSED' });
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await dialogGone();
    expect(stored(CLOSED).status).toBe('OPEN');
  });

  it('guarda rn016: encerrar pelo formulário envia status CLOSED e encerra', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    await user.selectOptions(statusSelect(dialog), 'Encerrado');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await dialogGone();

    const [put] = puts(requests);
    expect(put?.body).toMatchObject({ name: OPEN_NAME, status: 'CLOSED' });
    expect(stored(OPEN).status).toBe('CLOSED');
    expect(tableRows()[0]).toEqual([OPEN_NAME, '21/11/2026', 'Encerrado', 'EditarReabrirExcluir']);
  });

  it('guarda rn016: encerrar pelo formulário com exame em andamento mostra a recusa 409 da API e nada muda', async () => {
    installApi({ includeShowcase: true });
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    await replaceText(user, field(dialog, /^Nome/), 'Exame de novembro');
    await user.selectOptions(statusSelect(dialog), 'Encerrado');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível salvar');
    expect(alert).toHaveTextContent(REFUSAL_ONE);
    const [put] = puts(requests);
    expect(put?.body).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
    expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'OPEN' });
    expect(screen.getByRole('dialog', { name: 'Editar evento' })).toBeInTheDocument();
  });

  it.each([
    { name: OPEN_NAME, id: OPEN, row: 0, label: 'Aberto', status: 'OPEN' as const },
    { name: CLOSED_NAME, id: CLOSED, row: 1, label: 'Encerrado', status: 'CLOSED' as const },
  ])(
    'guarda rn016: renomear "$name" sem corrida salva (200) e a situação continua $label',
    async ({ name, id, row, label, status }) => {
      const { user } = await openEvents();
      const dialog = await openEdit(user, name);
      await renameAndSave(user, dialog, `${name} (turma da manhã)`);
      await dialogGone();

      expect(stored(id)).toMatchObject({ name: `${name} (turma da manhã)`, status });
      expect(screen.getByRole('status')).toHaveTextContent('Evento salvo.');
      expect(tableRows()[row]?.slice(0, 3)).toEqual([
        `${name} (turma da manhã)`,
        row === 0 ? '21/11/2026' : '01/03/2026',
        label,
      ]);
    },
  );
});

describe('regressão #212: o mock do PUT /events/{id} segue a API sem status (contrato)', () => {
  beforeEach(() => {
    installApi();
  });

  it.each([
    { id: OPEN, status: 'OPEN' as const },
    { id: CLOSED, status: 'CLOSED' as const },
  ])(
    'guarda rn016: sem status, ou com status null, o evento $status mantém a situação gravada',
    async ({ id, status }) => {
      const api = await otherExaminer();
      const absent = await api.put<ExamEvent>(`/events/${id}`, { name: 'Renomeado' });
      expect(absent).toMatchObject({ name: 'Renomeado', status });
      const empty = await api.put<ExamEvent>(`/events/${id}`, { name: 'De novo', status: null });
      expect(empty).toMatchObject({ name: 'De novo', status });
      expect(stored(id)).toMatchObject({ name: 'De novo', status });
    },
  );

  it('guarda rn016: evento encerrado por B e renomeado sem status continua encerrado (como `_keep_closed`)', async () => {
    const b = await otherExaminer();
    await updateEvent(b, OPEN, { name: OPEN_NAME, status: 'CLOSED' });
    const renamed = await b.put<ExamEvent>(`/events/${OPEN}`, { name: 'Exame de novembro' });
    expect(renamed).toMatchObject({ name: 'Exame de novembro', status: 'CLOSED' });
  });
});
