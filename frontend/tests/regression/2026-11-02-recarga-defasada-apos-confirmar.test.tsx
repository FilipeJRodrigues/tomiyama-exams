/**
 * Erro: logo depois de "Confirmar presença", a recarga de `GET /events/{id}/exams` pode
 * chegar defasada (o DynamoDB lê com consistência eventual) e vir sem o exame recém-criado.
 * A linha de Ana Souza voltava para "Confirmar presença" ao lado do aviso "Presença de Ana
 * Souza confirmada.".
 * Esperado: o exame devolvido pelo 201 do `POST /events/{id}/exams` continua na tela
 * ("Abrir exame", "Presente · Em andamento", filtro Presentes) mesmo que a recarga não o
 * traga (§ 6.3, RN005).
 * Issue: (nenhuma; endurecimento pedido no QA da tela Dia do exame, 2026-11-02)
 *
 * Adaptado no #198 (qa-frontend, 2026-11-30), sem mudar as asserções: desde o #198 o aluno com
 * `exam_in_progress` no próprio evento (`GET /students`) conta como presente mesmo que a lista de
 * exames não traga o exame. O exame da Helena (em andamento nos dados de vitrine) é decidido
 * antes, para a recarga vazia tirar só ela, como antes; e a lista de alunos lida depois do POST
 * também vem defasada (sem `exam_in_progress`), para a Ana continuar presente só pelo 201.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { getResponse, http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StudentView } from '../../src/api/types';
import { createMockDb, MOCK_EVENT_IDS } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { decideInProgress } from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const OPEN_EXAMS_URL = `${TEST_API_URL}/events/${MOCK_EVENT_IDS.open}/exams`;
const STUDENTS_URL = `${TEST_API_URL}/students`;

function rowOf(table: HTMLElement, name: string): HTMLElement {
  return within(table).getByRole('rowheader', { name }).closest('tr')!;
}

let handlers: ReturnType<typeof createHandlers>;

describe('exam day: stale reload after a confirmation (§ 6.3)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    const db = createMockDb({ includeShowcase: true });
    // #198: no exam in progress before the POST (see the comment at the top).
    decideInProgress(db);
    handlers = createHandlers({ baseUrl: TEST_API_URL, db });
    server.use(...handlers);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn005 keeps the exam of the 201 when the reload comes back without it', async () => {
    let posted = false;
    let staleReloads = 0;
    server.use(
      http.post(OPEN_EXAMS_URL, () => {
        posted = true;
        return undefined;
      }),
      http.get(OPEN_EXAMS_URL, () => {
        if (!posted) return undefined;
        staleReloads += 1;
        return HttpResponse.json([]);
      }),
      // #198: a students list read after the POST is stale too, without Ana's exam in progress.
      http.get(STUDENTS_URL, async ({ request }) => {
        if (!posted) return undefined;
        const answer = await getResponse(handlers, request.clone());
        if (!answer?.ok) return answer;
        const students = (await answer.json()) as StudentView[];
        return HttpResponse.json(
          students.map((student) => ({ ...student, exam_in_progress: null })),
        );
      }),
    );
    const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    const table = await screen.findByRole('table', { name: LIST });

    await user.click(
      within(rowOf(table, 'Ana Souza')).getByRole('button', {
        name: 'Confirmar presença de Ana Souza',
      }),
    );
    await waitFor(() => {
      expect(staleReloads).toBeGreaterThan(0);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const row = rowOf(screen.getByRole('table', { name: LIST }), 'Ana Souza');
    expect(within(row).getByRole('link', { name: 'Abrir exame de Ana Souza' })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Confirmar presença/ })).toBeNull();
    expect(row).toHaveTextContent('Presente · Em andamento');
    expect(screen.getByRole('status')).toHaveTextContent('Presença de Ana Souza confirmada.');
    expect(
      within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' })).getByRole('radio', {
        name: /^Presentes \(1\)$/,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
