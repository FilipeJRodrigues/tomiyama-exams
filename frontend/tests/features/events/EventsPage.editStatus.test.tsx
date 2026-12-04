/**
 * Events screen (§ 6.5), the "Situação" of the edit form (RN016, #212): the `PUT /events/{id}`
 * carries the status only when the examiner changed it from the one the dialog loaded; without
 * it the API keeps the stored one. The races with another examiner are in
 * `tests/regression/212-editar-evento-reabre-encerrado.test.tsx`; here, the choices made in the
 * form itself and a new opening of the dialog.
 */
import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import {
  EVENTS_URL,
  dialogGone,
  field,
  openEdit,
  openEvents,
  recordRequests,
  replaceText,
  statusSelect,
  tableRows,
  writes,
} from './helpers';

/** "Exame novembro/2026", 21/11/2026, open (first row). */
const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';

const REFUSAL_ONE =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.';

let db: MockDb;

function installApi(options: { includeShowcase?: boolean } = {}) {
  db = createMockDb(options);
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
}

function stored(id: string) {
  const event = db.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

function save(dialog: HTMLElement) {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

describe('events screen, the status of the edit form (§ 6.5, RN016, #212)', () => {
  beforeEach(() => {
    installApi();
  });

  it('rn016 choosing "Encerrado" and then "Aberto" again before saving sends only the name', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    await replaceText(user, field(dialog, /^Nome/), 'Exame de novembro');
    await user.selectOptions(statusSelect(dialog), 'Encerrado');
    await user.selectOptions(statusSelect(dialog), 'Aberto');
    await user.click(save(dialog));
    await dialogGone();

    expect(writes(requests)).toEqual([
      { method: 'PUT', url: `${EVENTS_URL}/${OPEN}`, body: { name: 'Exame de novembro' } },
    ]);
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'OPEN' });
    expect(screen.getByRole('status')).toHaveTextContent('Evento salvo.');
    expect(tableRows()[0]?.slice(0, 3)).toEqual(['Exame de novembro', '21/11/2026', 'Aberto']);
  });

  it('rn016 after the 409 refusal of the closing, choosing "Aberto" again saves the name without the status', async () => {
    installApi({ includeShowcase: true });
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    await replaceText(user, field(dialog, /^Nome/), 'Exame de novembro');
    await user.selectOptions(statusSelect(dialog), 'Encerrado');
    await user.click(save(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(REFUSAL_ONE);
    expect(stored(OPEN)).toMatchObject({ name: OPEN_NAME, status: 'OPEN' });

    // The form keeps what was typed; back to the status it loaded.
    expect(field(dialog, /^Nome/)).toHaveValue('Exame de novembro');
    await user.selectOptions(statusSelect(dialog), 'Aberto');
    await user.click(save(dialog));
    await dialogGone();

    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: 'Exame de novembro', status: 'CLOSED' },
      { name: 'Exame de novembro' },
    ]);
    expect(stored(OPEN)).toMatchObject({ name: 'Exame de novembro', status: 'OPEN' });
    expect(screen.getByRole('status')).toHaveTextContent('Evento salvo.');
  });

  it('rn016 each opening loads the status again: after a rename kept a closing made elsewhere, choosing "Aberto" reopens on purpose', async () => {
    const { user } = await openEvents();
    const first = await openEdit(user, OPEN_NAME);
    expect(statusSelect(first)).toHaveDisplayValue('Aberto');
    // Closed elsewhere (another examiner) while the dialog is open.
    db.events = db.events.map((event) =>
      event.id === OPEN ? { ...event, status: 'CLOSED' as const } : event,
    );
    await replaceText(user, field(first, /^Nome/), 'Exame de novembro');
    await user.click(save(first));
    await dialogGone();
    expect(stored(OPEN).status).toBe('CLOSED');
    expect(tableRows()[0]?.[2]).toBe('Encerrado');

    // The new opening starts from the event the save brought back: closed.
    const requests = recordRequests();
    const second = await openEdit(user, 'Exame de novembro');
    expect(statusSelect(second)).toHaveDisplayValue('Encerrado');
    await user.selectOptions(statusSelect(second), 'Aberto');
    await user.click(save(second));
    await dialogGone();

    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: 'Exame de novembro', status: 'OPEN' },
    ]);
    expect(stored(OPEN).status).toBe('OPEN');
    expect(tableRows()[0]?.slice(0, 3)).toEqual(['Exame de novembro', '21/11/2026', 'Aberto']);
  });
});
