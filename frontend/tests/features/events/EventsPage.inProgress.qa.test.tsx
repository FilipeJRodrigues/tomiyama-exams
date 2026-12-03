/**
 * QA #198 (etapa 2): encerrar evento com exames em andamento pela tela de Eventos (§ 6.5, RN016),
 * casos além da suíte: o seletor "Situação" do formulário de edição (o 409 da API aparece no
 * formulário, como diz o `STATUS_HELP`) e a janela de encerrar no celular (§ 6.7), que desde o
 * #211 oferece "Encerrar mesmo assim".
 */
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import { openEdit, recordRequests, statusSelect, writes } from './helpers';

const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
const REFUSAL_ONE =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.';

let db: MockDb;

describe('QA #198: encerrar com exames em andamento na tela de Eventos (§ 6.5, RN016)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    // Helena's exam is in progress in the open event.
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn016 "Encerrado" no formulário de edição: o 409 da API aparece no formulário e nada é gravado', async () => {
    const requests = recordRequests();
    const { user } = await renderApp({ route: '/eventos', signedInAs: 'examiner' });
    await screen.findByRole('table', { name: 'Eventos' });
    const edit = await openEdit(user, OPEN_NAME);
    await user.selectOptions(statusSelect(edit), 'CLOSED');
    await user.click(within(edit).getByRole('button', { name: 'Salvar' }));

    expect(await within(edit).findByRole('alert')).toHaveTextContent(REFUSAL_ONE);
    expect(screen.getByRole('dialog', { name: 'Editar evento' })).toBeInTheDocument();
    expect(writes(requests)).toHaveLength(1);
    expect(db.events.find((event) => event.id === OPEN)?.status).toBe('OPEN');
  });

  it('rn016 a 320 px: a janela em tela cheia mostra o aviso, "Cancelar" com o foco e "Encerrar mesmo assim"', async () => {
    setViewportWidth(320);
    const { user } = await renderApp({ route: '/eventos', signedInAs: 'examiner' });
    const list = await screen.findByRole('list', { name: 'Eventos' });
    await user.click(within(list).getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });

    expect(dialog).toHaveAttribute('data-full-screen', 'true');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(REFUSAL_ONE);
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });
    expect(within(dialog).getByRole('button', { name: 'Encerrar mesmo assim' })).toBeEnabled();
    expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
  });
});
