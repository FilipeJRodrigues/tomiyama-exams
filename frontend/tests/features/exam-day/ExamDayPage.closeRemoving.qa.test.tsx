/**
 * QA #211 (etapa 2): o Dia do exame (§ 6.3) com o encerramento que remove as presenças (§ 6.5),
 * casos além da suíte do `frontend`: "Cancelar" na segunda etapa, releituras atrasadas dos alunos
 * e dos exames do evento juntas, reabrir depois (o aluno removido volta a "Confirmar presença"),
 * 404 do `POST` e `Esc` enquanto a lista carrega.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApiClient, type ApiClient } from '../../../src/api/client';
import { listEventExams, listStudents } from '../../../src/api/queries';
import { createMockAuth } from '../../../src/auth/mockAuth';
import { createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import {
  ANA,
  HELENA,
  LIST_LABEL,
  OPEN,
  OPEN_EXAMS_URL,
  OPEN_NAME,
  SECOND_TITLE,
  buttonTexts,
  expectFocusOn,
  holdInProgress,
  listedStudents,
  openFirstStep,
  recordClosings,
  secondStepWithList,
  toSecondStep,
  visibleClose,
} from '../events/closingHelpers';
import { dialogGone, gate, recordRequests, writes } from '../events/helpers';

const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const STUDENTS_URL = `${TEST_API_URL}/students`;

let db: MockDb;

async function examinerApi(): Promise<ApiClient> {
  const auth = createMockAuth(null);
  await auth.signIn({ email: 'examiner@example.com', password: 'senha-teste', role: 'examiner' });
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
}

function rowOf(name: string): HTMLElement {
  const table = screen.getByRole('table', { name: LIST });
  return within(table).getByRole('rowheader', { name }).closest('tr')!;
}

function controls(element: HTMLElement): (string | null)[] {
  return Array.from(element.querySelectorAll('button, a[href]')).map((control) =>
    control.getAttribute('aria-label'),
  );
}

function statusButton(): HTMLElement {
  return screen.getByRole('button', { name: /^(Encerrar|Reabrir) evento Exame novembro\/2026$/ });
}

async function openExamDay() {
  const result = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: LIST });
  return result;
}

describe('QA #211: Dia do exame com o encerramento que remove as presenças (§ 6.3, § 6.5)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn020 "Cancelar" na segunda etapa: nada enviado, o foco volta ao "Encerrar evento" e as linhas não mudam', async () => {
    const requests = recordRequests();
    const closings = recordClosings();
    const { user } = await openExamDay();
    const { dialog } = await secondStepWithList(user);
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();

    expect(statusButton()).toHaveAccessibleName(`Encerrar evento ${OPEN_NAME}`);
    expect(statusButton()).toHaveFocus();
    expect(closings).toEqual([]);
    expect(writes(requests)).toEqual([]);
    expect(controls(rowOf('Helena Prado'))).toEqual([
      'Abrir exame de Helena Prado',
      'Remover presença de Helena Prado',
    ]);
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('rn020 releituras atrasadas dos alunos e dos exames do evento juntas não trazem as linhas removidas de volta', async () => {
    holdInProgress(db, ANA, 0);
    const { user } = await openExamDay();
    const api = await examinerApi();
    const staleStudents = await listStudents(api, { active: true });
    const staleExams = await listEventExams(api, OPEN);
    server.use(
      http.get(STUDENTS_URL, () => HttpResponse.json(staleStudents)),
      http.get(OPEN_EXAMS_URL, ({ request }) =>
        new URL(request.url).searchParams.has('include')
          ? undefined
          : HttpResponse.json(staleExams),
      ),
    );
    const { confirm } = await secondStepWithList(user, 2);
    await user.click(confirm);
    await dialogGone();
    await waitFor(() => {
      expect(screen.getByRole('note')).toHaveTextContent('Evento encerrado');
    });

    for (const name of ['Ana Souza', 'Helena Prado']) {
      const row = rowOf(name);
      expect(controls(row), `${name} sem ação no evento encerrado`).toEqual([]);
      expect(row).toHaveTextContent('Elegível');
      expect(row).not.toHaveTextContent('Presente');
    }
    expect(screen.queryAllByRole('button', { name: /^Remover presença/ })).toEqual([]);
    expect(screen.queryAllByRole('link', { name: /^Abrir exame de (Ana|Helena)/ })).toEqual([]);
    expect(staleExams.some((exam) => exam.student_id === HELENA)).toBe(true);
  });

  it('rn020 reabrir depois de encerrar removendo: os alunos removidos voltam a ter "Confirmar presença"', async () => {
    const { user } = await openExamDay();
    const { confirm } = await secondStepWithList(user);
    await user.click(confirm);
    await dialogGone();
    await waitFor(() => {
      expect(statusButton()).toHaveAccessibleName(`Reabrir evento ${OPEN_NAME}`);
    });

    await user.click(statusButton());
    const reopen = await screen.findByRole('dialog', { name: 'Reabrir evento' });
    await user.click(within(reopen).getByRole('button', { name: 'Reabrir' }));
    await dialogGone();
    await waitFor(() => {
      expect(controls(rowOf('Helena Prado'))).toEqual(['Confirmar presença de Helena Prado']);
    });
    expect(screen.queryByRole('note')).toBeNull();

    // A new attendance is a new exam (new id): the exams this session saw go away do not hide it.
    await user.click(screen.getByRole('button', { name: 'Confirmar presença de Helena Prado' }));
    await waitFor(() => {
      expect(controls(rowOf('Helena Prado'))).toEqual([
        'Abrir exame de Helena Prado',
        'Remover presença de Helena Prado',
      ]);
    });
    // And the next closing lists her again, with no mark yet.
    const { dialog } = await secondStepWithList(user);
    expect(listedStudents(dialog)).toEqual(['Helena Prado · nenhuma marcação']);
  });

  it('rn020 404 do POST (evento excluído): a mensagem, só "Fechar" com o foco, e ao fechar o foco não se perde', async () => {
    const { user } = await openExamDay();
    const { dialog, confirm } = await secondStepWithList(user);
    db.events = db.events.filter((event) => event.id !== OPEN);
    await user.click(confirm);

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Evento não encontrado');
    expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
    await expectFocusOn(visibleClose(dialog));
    await user.click(visibleClose(dialog)!);
    await dialogGone();
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  it('rn020 Esc enquanto a lista carrega fecha a janela, nada é enviado e o foco volta ao botão', async () => {
    const held = gate();
    server.use(
      http.get(OPEN_EXAMS_URL, async ({ request }) => {
        if (new URL(request.url).searchParams.has('include')) await held.wait;
        return undefined;
      }),
    );
    const closings = recordClosings();
    const { user } = await openExamDay();
    const first = await openFirstStep(user);
    const dialog = await toSecondStep(user, first);
    expect(within(dialog).queryByRole('list', { name: LIST_LABEL })).toBeNull();
    expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await dialogGone();
    held.release();

    expect(statusButton()).toHaveFocus();
    expect(closings).toEqual([]);
    expect(db.events.find((event) => event.id === OPEN)?.status).toBe('OPEN');
  });
});
