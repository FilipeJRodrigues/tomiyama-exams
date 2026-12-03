/**
 * QA #211 (etapa 2, § 6.5): encerrar evento com exames em andamento removendo as presenças, casos
 * além da suíte do `frontend`:
 * - `usePendingAttendances` grava o estado durante a renderização: sem aviso do React, sem laço,
 *   uma leitura e a lista posta na tela uma vez só;
 * - a lista fica congelada com o cache trocado, relido ou invalidado em segundo plano, também
 *   depois de "Tentar de novo", e o `POST` leva a lista da tela;
 * - uma nova abertura nunca mostra a lista guardada da abertura anterior;
 * - exame decidido na resposta fica fora da lista e do pedido; aluno excluído com o rótulo;
 * - 400, 403 e 401 do `POST`;
 * - teclado do começo ao fim;
 * - LGPD: nenhum dado de aluno no console nem na URL.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { ExamWithMarkCount } from '../../../src/api/types';
import { createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import {
  ANA,
  CLOSE_ANYWAY,
  CLOSE_URL,
  CLOSING_FAKE_CLOCK,
  FAILURE,
  HELENA,
  LIST_CHANGED,
  LIST_LABEL,
  OPEN,
  OPEN_EXAMS_URL,
  OPEN_NAME,
  SECOND_TITLE,
  TOO_MANY,
  buttonTexts,
  closingBody,
  decideExamOf,
  expectFocusOn,
  holdInProgress,
  listedStudents,
  openFirstStep,
  passActivationDelay,
  recordClosings,
  recordMarkedReads,
  secondStepWithList,
  toSecondStep,
  visibleClose,
} from './closingHelpers';
import { dialogGone, gate, openEvents } from './helpers';

const REACT_WARNINGS =
  /Too many re-renders|Maximum update depth|Cannot update a component|while rendering a different component|setState.*render/i;
const WITH_MARKS_KEY = ['eventExamsWithMarks', OPEN] as const;

let db: MockDb;
let consoleError: MockInstance;

function reactWarnings(): string[] {
  return consoleError.mock.calls
    .map((call) => call.map(String).join(' '))
    .filter((text) => REACT_WARNINGS.test(text));
}

function stored(id: string) {
  return db.events.find((candidate) => candidate.id === id);
}

/** The list as the API would answer it now, with the marks (to lay over the cache). */
function listOf(...students: { id: string; name: string; marks: number }[]): ExamWithMarkCount[] {
  const template = db.exams.find((exam) => exam.student_id === HELENA && exam.event_id === OPEN);
  if (!template) throw new Error('sem o exame da Helena');
  return students.map(({ id, name, marks }) => ({
    ...template,
    id: `6f2c8d1e-4b3a-4c5d-9e6f-${OPEN.slice(-2)}${id.slice(-10)}`,
    student_id: id,
    student_name: name,
    marked_count: marks,
  }));
}

describe('QA #211: janela de encerrar removendo as presenças (§ 6.5, RN016, RN020)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    consoleError = vi.spyOn(console, 'error');
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
    consoleError.mockRestore();
  });

  describe('lista lida na segunda etapa (usePendingAttendances)', () => {
    it('rn020 sem aviso do React nem laço: uma leitura, e a lista entra na tela uma vez só', async () => {
      const reads = recordMarkedReads();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      const added: string[] = [];
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of Array.from(record.addedNodes)) {
            if (!(node instanceof HTMLElement)) continue;
            const lists = [
              ...(node.matches('ul') ? [node] : []),
              ...Array.from(node.querySelectorAll('ul')),
            ];
            for (const list of lists) {
              if (list.getAttribute('aria-label') === LIST_LABEL) added.push(list.outerHTML);
            }
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const dialog = await toSecondStep(user, first);
      await within(dialog).findByRole('list', { name: LIST_LABEL });
      // Room for any extra render or read to happen.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      observer.disconnect();

      expect(reads).toHaveLength(1);
      expect(added, 'a lista é posta na tela uma vez').toHaveLength(1);
      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      expect(reactWarnings()).toEqual([]);
    });

    it('rn020 congelada: o cache trocado, invalidado e relido em segundo plano não muda a lista; o POST leva a da tela', async () => {
      const reads = recordMarkedReads();
      const closings = recordClosings();
      const { user, queryClient } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      // Another examiner confirms Ana; the cache gets another list in several ways.
      holdInProgress(db, ANA, 0);
      await act(async () => {
        queryClient.setQueryData(
          WITH_MARKS_KEY,
          listOf(
            { id: ANA, name: 'Ana Souza', marks: 0 },
            { id: HELENA, name: 'Helena Prado', marks: 3 },
          ),
        );
        await queryClient.invalidateQueries();
        await queryClient.refetchQueries({ queryKey: WITH_MARKS_KEY });
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      expect(confirm).toHaveTextContent('Encerrar e remover 1 presença');
      expect(reads, 'nenhuma releitura da lista com a janela aberta').toHaveLength(1);
      await user.click(confirm);

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(LIST_CHANGED);
      expect(closings.map((request) => request.body)).toEqual([closingBody([HELENA])]);
      expect(stored(OPEN)?.status).toBe('OPEN');
      expect(reactWarnings()).toEqual([]);
    });

    it('rn020 congelada depois de "Tentar de novo": a lista que chegou não muda com o foco da janela', async () => {
      let failures = 1;
      server.use(
        http.get(OPEN_EXAMS_URL, ({ request }) => {
          if (!new URL(request.url).searchParams.has('include') || failures === 0) return undefined;
          failures -= 1;
          return HttpResponse.json({ message: 'Erro interno.' }, { status: 500 });
        }),
      );
      const reads = recordMarkedReads();
      const { user, queryClient } = await openEvents();
      const first = await openFirstStep(user);
      const dialog = await toSecondStep(user, first);
      await user.click(
        await within(dialog).findByRole('button', { name: 'Tentar de novo' }, { timeout: 10000 }),
      );
      await within(dialog).findByRole('list', { name: LIST_LABEL });
      const readsAfterRetry = reads.length;

      holdInProgress(db, ANA, 0);
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await queryClient.invalidateQueries();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      expect(reads).toHaveLength(readsAfterRetry);
      expect(
        within(dialog).getByRole('button', { name: 'Encerrar e remover 1 presença' }),
      ).toBeEnabled();
      expect(reactWarnings()).toEqual([]);
    }, 20000);

    it('rn020 uma nova abertura nunca mostra a lista guardada da anterior: carrega e mostra a nova', async () => {
      const { user } = await openEvents();
      const { dialog } = await secondStepWithList(user);
      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      await dialogGone();

      holdInProgress(db, ANA, 0);
      const held = gate();
      server.use(
        http.get(OPEN_EXAMS_URL, async ({ request }) => {
          if (new URL(request.url).searchParams.has('include')) await held.wait;
          return undefined;
        }),
      );
      const again = await openFirstStep(user, 2);
      const second = await toSecondStep(user, again);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(within(second).queryByRole('list')).toBeNull();
      expect(buttonTexts(second)).toEqual(['[Fechar]', 'Cancelar']);

      held.release();
      await within(second).findByRole('list', { name: LIST_LABEL });
      expect(listedStudents(second)).toEqual([
        'Ana Souza · nenhuma marcação',
        'Helena Prado · 3 marcações',
      ]);
      expect(
        within(second).getByRole('button', { name: 'Encerrar e remover 2 presenças' }),
      ).toBeEnabled();
    });

    it('rn020 exame decidido na resposta fica fora da lista e do POST', async () => {
      holdInProgress(db, ANA, 2);
      decideExamOf(db, ANA);
      const closings = recordClosings();
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user, 1);
      expect(listedStudents(dialog)).toEqual(['Helena Prado · 3 marcações']);
      await user.click(confirm);
      await dialogGone();
      expect(closings.map((request) => request.body)).toEqual([closingBody([HELENA])]);
      expect(
        db.exams.find((exam) => exam.student_id === ANA && exam.event_id === OPEN)?.status,
      ).toBe('APPROVED');
    });

    it('rn020 aluno excluído (student_name null): "Aluno excluído · 2 marcações"', async () => {
      server.use(
        http.get(OPEN_EXAMS_URL, ({ request }) =>
          new URL(request.url).searchParams.has('include')
            ? HttpResponse.json(
                listOf({ id: HELENA, name: 'x', marks: 2 }).map((exam) => ({
                  ...exam,
                  student_name: null,
                })),
              )
            : undefined,
        ),
      );
      const { user } = await openEvents();
      const { dialog } = await secondStepWithList(user);
      expect(listedStudents(dialog)).toEqual(['Aluno excluído · 2 marcações']);
    });
  });

  describe('recusas do POST', () => {
    it('rn020 400 (mais de 33, pela API): a mensagem, só "Fechar" com o foco, e nada encerrado', async () => {
      server.use(
        http.post(CLOSE_URL, () => HttpResponse.json({ message: TOO_MANY }, { status: 400 })),
      );
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      await user.click(confirm);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(FAILURE);
      expect(alert).toHaveTextContent(TOO_MANY);
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
      await expectFocusOn(visibleClose(dialog));
      expect(stored(OPEN)?.status).toBe('OPEN');
    });

    it('rn020 403: "Sem permissão" com a mensagem, e o botão fica para tentar de novo', async () => {
      const message = 'Esta área é dos examinadores';
      server.use(http.post(CLOSE_URL, () => HttpResponse.json({ message }, { status: 403 })));
      const { user } = await openEvents();
      const { dialog, confirm } = await secondStepWithList(user);
      await user.click(confirm);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Sem permissão');
      expect(alert).toHaveTextContent(message);
      expect(buttonTexts(dialog)).toEqual([
        '[Fechar]',
        'Cancelar',
        'Encerrar e remover 1 presença',
      ]);
      expect(stored(OPEN)?.status).toBe('OPEN');
    });

    it('rn020 401: a sessão acaba e a tela sai, sem janela presa', async () => {
      server.use(
        http.post(CLOSE_URL, () => HttpResponse.json({ message: 'Unauthorized' }, { status: 401 })),
      );
      const { user } = await openEvents();
      const { confirm } = await secondStepWithList(user);
      await user.click(confirm);
      await waitFor(() => {
        expect(screen.queryByRole('table', { name: 'Eventos' })).not.toBeInTheDocument();
      });
      await dialogGone();
      expect(stored(OPEN)?.status).toBe('OPEN');
    });
  });

  it('rn020 só pelo teclado: Tab chega a "Encerrar mesmo assim", Enter leva à segunda etapa, e o botão vermelho encerra', async () => {
    const closings = recordClosings();
    const { user } = await openEvents();
    const first = await openFirstStep(user);
    await expectFocusOn(within(first).getByRole('button', { name: 'Cancelar' }));
    await user.tab();
    expect(within(first).getByRole('button', { name: CLOSE_ANYWAY })).toHaveFocus();
    await user.keyboard('{Enter}');

    const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
    const confirm = await within(dialog).findByRole('button', {
      name: 'Encerrar e remover 1 presença',
    });
    await expectFocusOn(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(closings).toEqual([]);
    await user.tab();
    expect(confirm).toHaveFocus();
    // The examiner reads the list: the buttons of the step take the Enter again (#211).
    passActivationDelay();
    await user.keyboard('{Enter}');
    await dialogGone();
    expect(closings.map((request) => request.body)).toEqual([closingBody([HELENA])]);
    expect(screen.getByRole('button', { name: `Reabrir evento ${OPEN_NAME}` })).toHaveFocus();
  });

  it('rn020 LGPD: nenhum nome de aluno no console nem nas URLs pedidas', async () => {
    const logs = (['log', 'info', 'warn', 'debug'] as const).map((level) =>
      vi.spyOn(console, level),
    );
    const urls: string[] = [];
    const record = ({ request }: { request: Request }) => {
      urls.push(request.url);
      return undefined;
    };
    server.use(http.get(`${TEST_API_URL}/*`, record), http.post(`${TEST_API_URL}/*`, record));
    holdInProgress(db, ANA, 1);
    const { user } = await openEvents();
    const { confirm } = await secondStepWithList(user, 2);
    await user.click(confirm);
    await dialogGone();

    const names = /Ana Souza|Helena Prado/;
    const printed = [...logs, consoleError]
      .flatMap((spy) => spy.mock.calls)
      .map((call) => call.map(String).join(' '));
    expect(printed.filter((text) => names.test(text))).toEqual([]);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((url) => names.test(decodeURIComponent(url)))).toEqual([]);
    for (const spy of logs) spy.mockRestore();
  });
});
