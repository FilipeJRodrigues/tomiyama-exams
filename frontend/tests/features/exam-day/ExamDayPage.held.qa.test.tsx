/**
 * QA #198 (etapa 2): Dia do exame (§ 6.3) com o aluno preso em outro evento e a janela de
 * encerrar, casos além da suíte: o "Abrir exame" do outro evento abre a tela do exame dele
 * (§ 6.4), e a janela, que lê os exames com a mesma chave de cache da lista do evento, não faz a
 * lista piscar nem a troca pelo erro de carga quando a leitura dela demora ou falha.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { decideInProgress, dialogGone, gate } from '../events/helpers';

const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
const CLOSED = MOCK_EVENT_IDS.closed;
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const OPEN_EXAMS_URL = `${TEST_API_URL}/events/${OPEN}/exams`;
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const REFUSAL_ONE =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.';

let db: MockDb;

function rowOf(name: string): HTMLElement {
  const table = screen.getByRole('table', { name: LIST });
  return within(table).getByRole('rowheader', { name }).closest('tr')!;
}

describe('QA #198: Dia do exame, aluno preso em outro evento e a janela de encerrar', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn005 o "Abrir exame" do outro evento abre a tela do exame nesse evento', async () => {
    const template = db.exams[0]!;
    db.exams.push({
      ...template,
      id: '6f2c8d1e-4b3a-4c5d-9e6f-0c1b2c3d4e03',
      event_id: CLOSED,
      student_id: CARLA,
      status: 'IN_PROGRESS',
      decided_by_id: null,
      decided_at: null,
    });
    const { user, router } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });

    await user.click(
      within(rowOf('Carla Mendes')).getByRole('link', {
        name: 'Abrir exame de Carla Mendes no evento Exame março/2026',
      }),
    );
    await waitFor(() => {
      expect(router.state.location.pathname).toContain(CLOSED);
    });
    expect(router.state.location.pathname).toContain(CARLA);
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(/Carla Mendes/);
  });

  it('rn016 enquanto a janela lê os exames, a lista do evento fica na tela (sem "Carregando alunos…")', async () => {
    const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    const hold = gate();
    server.use(
      http.get(OPEN_EXAMS_URL, async () => {
        await hold.wait;
        return undefined;
      }),
    );
    await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });

    await within(dialog).findByText('Carregando exames do evento…');
    expect(screen.getByRole('table', { name: LIST, hidden: true })).toBeInTheDocument();
    expect(screen.queryByText('Carregando alunos…')).toBeNull();
    hold.release();
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL_ONE);
    });
    expect(screen.getByRole('table', { name: LIST, hidden: true })).toBeInTheDocument();
  });

  it('rn016 a leitura da janela falha (500): confirmação normal, a lista fica e "Cancelar" volta ao botão', async () => {
    decideInProgress(db);
    const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    server.use(
      http.get(OPEN_EXAMS_URL, () =>
        HttpResponse.json({ message: 'Erro interno' }, { status: 500 }),
      ),
    );
    const trigger = screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });

    await within(dialog).findByRole('button', { name: 'Encerrar' });
    expect(screen.getByRole('table', { name: LIST, hidden: true })).toBeInTheDocument();
    expect(screen.queryByText('Não foi possível carregar os alunos')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    expect(trigger).toHaveFocus();
    expect(screen.getByRole('table', { name: LIST })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
