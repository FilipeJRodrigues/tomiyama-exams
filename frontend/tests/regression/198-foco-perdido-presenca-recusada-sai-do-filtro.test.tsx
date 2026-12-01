/**
 * Erro (QA do #198, etapa 2, 2026-11-30): no Dia do exame (§ 6.3) com o filtro "Elegíveis", o
 * examinador aperta "Confirmar presença" de um aluno que outro examinador prendeu num exame em
 * andamento de outro evento (corrida, RN005). A API recusa com 409 e a lista de alunos é
 * recarregada. Desde o #198 o aluno preso passa a contar em "Bloqueados", então a linha (ou o
 * cartão, no celular) sai da lista filtrada, e o botão que tinha o foco some com ela. O ajuste
 * de foco do #198 só leva o foco ao novo "Abrir exame" quando a linha continua na tela. Aqui o
 * foco cai no `body` (§ 6.7). Isso já acontecia na recusa 400 de um aluno que deixou de ser
 * elegível (a recarga o tira de "Elegíveis"), e com o #198 passou a acontecer também na corrida
 * do RN005.
 * Esperado: o foco não se perde quando a linha recusada sai da lista filtrada; ele vai a um
 * lugar da página (na tela, o padrão para foco perdido é o título "Dia do exame").
 * Issue: #198
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';
import { setViewportWidth } from '../viewport';

/** "Exame março/2026", closed. */
const CLOSED = MOCK_EVENT_IDS.closed;
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';

let db: MockDb;

/** Another examiner confirmed Carla in the closed event before it closed; this list is older. */
function heldInClosedEvent() {
  const template = db.exams[0];
  if (!template) throw new Error('sem exame nos dados de vitrine');
  db.exams.push({
    ...template,
    id: '6f2c8d1e-4b3a-4c5d-9e6f-0b1b2c3d4e03',
    event_id: CLOSED,
    student_id: CARLA,
    status: 'IN_PROGRESS',
    decided_by_id: null,
    decided_at: null,
  });
}

function filterRadio(name: RegExp) {
  return within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' })).getByRole('radio', {
    name,
  });
}

function focusLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

/** "Confirmar presença" of Carla under "Elegíveis"; the refusal takes her out of the list. */
async function refusedUnderEligibleFilter(
  listRole: 'table' | 'list',
  prepare: () => void,
  isGone: () => boolean,
) {
  const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
  await screen.findByRole(listRole, { name: LIST });
  await user.click(filterRadio(/^Elegíveis/));
  prepare();
  const button = screen.getByRole('button', { name: 'Confirmar presença de Carla Mendes' });
  await user.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Não foi possível confirmar a presença de Carla Mendes',
  );
  await waitFor(() => {
    expect(isGone(), 'a linha de Carla saiu da lista filtrada').toBe(true);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('Dia do exame: presença recusada e a linha sai do filtro (§ 6.3, § 6.7, RN005, #198)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn005 tabela: recusa 409 do aluno preso em outro evento; o foco não se perde', async () => {
    await refusedUnderEligibleFilter(
      'table',
      heldInClosedEvent,
      () => screen.queryByRole('rowheader', { name: 'Carla Mendes' }) === null,
    );
    await waitFor(() => {
      expect(focusLost(), 'o foco não cai no body').toBe(false);
    });
  });

  it('rn005 cartões a 390 px: recusa 409 do aluno preso em outro evento; o foco não se perde', async () => {
    setViewportWidth(390);
    await refusedUnderEligibleFilter(
      'list',
      heldInClosedEvent,
      () => screen.queryByRole('heading', { name: 'Carla Mendes' }) === null,
    );
    await waitFor(() => {
      expect(focusLost(), 'o foco não cai no body').toBe(false);
    });
  });

  it('rn005 tabela: recusa 400 de quem deixou de ser elegível; o foco não se perde', async () => {
    await refusedUnderEligibleFilter(
      'table',
      () => {
        const carla = db.students.find((item) => item.student.id === CARLA);
        if (!carla) throw new Error('sem a Carla nos dados de vitrine');
        carla.eligibility = {
          ...carla.eligibility,
          eligible: false,
          reasons: ['Carência mínima não cumprida'],
        };
      },
      () => screen.queryByRole('rowheader', { name: 'Carla Mendes' }) === null,
    );
    await waitFor(() => {
      expect(focusLost(), 'o foco não cai no body').toBe(false);
    });
  });
});
