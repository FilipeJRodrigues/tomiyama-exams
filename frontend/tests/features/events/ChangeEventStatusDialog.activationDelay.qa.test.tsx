/**
 * QA #211 (rodada da trava do clique duplo): casos além da suíte do `frontend` para a segunda
 * etapa de "Encerrar evento" (§ 6.5, § 6.7, RN016, RN020). Toque duplo, a trava contada de novo a
 * cada abertura e a cada aparição do botão vermelho (também depois de "Tentar de novo"), nenhum
 * aviso do React nem estado preso depois de um clique ignorado, e o 404 da leitura da lista:
 * outro 404 (que não é "Evento não encontrado") não tira o evento da lista, e no Dia do exame o
 * 404 deixa só "Fechar", sem laço de leitura, com o foco no título ao fechar (também com a janela
 * fechada antes de o 404 chegar). A mesma janela fechada na tela de Eventos é a regressão
 * `tests/regression/211-foco-perdido-404-lista-depois-de-fechar.test.tsx`.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import {
  BUSY,
  CLOSE_ANYWAY,
  CLOSING_FAKE_CLOCK,
  HELENA,
  LIST_LABEL,
  OPEN,
  OPEN_EXAMS_URL,
  OPEN_NAME,
  SECOND_TITLE,
  buttonTexts,
  closingBody,
  expectFocusOn,
  openFirstStep,
  passActivationDelay,
  recordClosings,
  recordMarkedReads,
  toSecondStep,
  visibleClose,
} from './closingHelpers';
import { EVENTS_URL, dialogGone, gate, openEvents } from './helpers';

const RED_BUTTON = 'Encerrar e remover 1 presença';

/** Real React warnings (the `act(...)` notices of the test setup are not about the screen). */
const REACT_WARNINGS =
  /Too many re-renders|Maximum update depth|Cannot update a component|while rendering a different component|setState.*render|cannot be given refs|unique "key"|React does not recognize/i;

let db: MockDb;

/** Real time longer than the exit transition of a dialog; the clock of the delay stays still. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
}

function statusButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: `Encerrar evento ${OPEN_NAME}` });
}

/** Another examiner removes the attendances and deletes the event. */
function deleteOpenEvent(): void {
  db.exams = db.exams.filter((exam) => exam.event_id !== OPEN);
  db.events = db.events.filter((event) => event.id !== OPEN);
}

function holdTheList() {
  const held = gate();
  server.use(
    http.get(OPEN_EXAMS_URL, async ({ request }) => {
      if (new URL(request.url).searchParams.has('include')) await held.wait;
      return undefined;
    }),
  );
  return held;
}

function recordPlainExamReads(): string[] {
  const reads: string[] = [];
  server.use(
    http.get(OPEN_EXAMS_URL, ({ request }) => {
      if (!new URL(request.url).searchParams.has('include')) reads.push(request.url);
      return undefined;
    }),
  );
  return reads;
}

function recordEventReads(): string[] {
  const reads: string[] = [];
  server.use(
    http.get(EVENTS_URL, ({ request }) => {
      reads.push(request.url);
      return undefined;
    }),
  );
  return reads;
}

describe('QA #211: trava de 500 ms dos botões da segunda etapa e o 404 da lista (§ 6.5, RN020)', () => {
  let consoleError: MockInstance;
  let consoleWarn: MockInstance;

  function reactWarnings(): string[] {
    return [...consoleError.mock.calls, ...consoleWarn.mock.calls]
      .map((call) => call.map(String).join(' '))
      .filter((text) => REACT_WARNINGS.test(text));
  }

  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    consoleError = vi.spyOn(console, 'error');
    consoleWarn = vi.spyOn(console, 'warn');
  });

  afterEach(() => {
    vi.useRealTimers();
    consoleError.mockRestore();
    consoleWarn.mockRestore();
  });

  describe('toque duplo em "Encerrar mesmo assim"', () => {
    it('rn020 com a lista já na tela: o segundo toque, no botão vermelho, não envia nem fecha', async () => {
      const closings = recordClosings();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await user.pointer({
        keys: '[TouchA]',
        target: within(first).getByRole('button', { name: CLOSE_ANYWAY }),
      });
      const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });
      const confirm = await within(dialog).findByRole('button', { name: RED_BUTTON });

      await user.pointer({ keys: '[TouchA]', target: confirm });
      await settle();

      expect(closings).toEqual([]);
      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(dialog);
    });

    it('rn020 com a lista carregando: o segundo toque, em "Cancelar", não fecha a janela', async () => {
      const held = holdTheList();
      const { user } = await openEvents();
      const first = await openFirstStep(user);
      await user.pointer({
        keys: '[TouchA]',
        target: within(first).getByRole('button', { name: CLOSE_ANYWAY }),
      });
      const dialog = await screen.findByRole('dialog', { name: SECOND_TITLE });

      await user.pointer({
        keys: '[TouchA]',
        target: within(dialog).getByRole('button', { name: 'Cancelar' }),
      });
      await settle();

      expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(dialog);
      held.release();
      await within(dialog).findByRole('list', { name: LIST_LABEL });
    });
  });

  it('rn020 cliques ignorados não prendem nada: depois dos 500 ms, um clique duplo envia um POST só, sem aviso do React', async () => {
    const closings = recordClosings();
    const { user } = await openEvents();
    const first = await openFirstStep(user);
    const dialog = await toSecondStep(user, first);
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
    await user.click(cancel);
    const confirm = await within(dialog).findByRole('button', { name: RED_BUTTON });
    await user.click(confirm);
    await user.keyboard('{Enter}');
    await settle();
    expect(closings).toEqual([]);

    passActivationDelay();
    await user.dblClick(confirm);
    await dialogGone();
    expect(closings.map((request) => request.body)).toEqual([closingBody([HELENA])]);
    expect(reactWarnings()).toEqual([]);
  });

  it('rn020 cada abertura conta de novo: fechada depois da trava e aberta outra vez, a nova segunda etapa ignora o clique logo ao aparecer', async () => {
    const { user } = await openEvents();
    const first = await openFirstStep(user);
    const dialog = await toSecondStep(user, first);
    await within(dialog).findByRole('list', { name: LIST_LABEL });
    passActivationDelay();
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();

    const again = await openFirstStep(user);
    const second = await toSecondStep(user, again);
    await user.click(within(second).getByRole('button', { name: 'Cancelar' }));
    await settle();
    expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(second);
    const confirm = await within(second).findByRole('button', { name: RED_BUTTON });
    await user.click(confirm);
    await settle();
    expect(screen.getByRole('dialog', { name: SECOND_TITLE })).toBe(second);
  });

  it('rn020 depois de "Tentar de novo", o botão vermelho conta de quando a lista chega, não do início da etapa', async () => {
    let failures = 1;
    server.use(
      http.get(OPEN_EXAMS_URL, ({ request }) => {
        if (!new URL(request.url).searchParams.has('include') || failures === 0) return undefined;
        failures -= 1;
        return HttpResponse.json({ message: BUSY }, { status: 503 });
      }),
    );
    const closings = recordClosings();
    const { user } = await openEvents();
    const first = await openFirstStep(user);
    const dialog = await toSecondStep(user, first);
    const retry = await within(dialog).findByRole('button', { name: 'Tentar de novo' });
    passActivationDelay();
    await user.click(retry);
    const confirm = await within(dialog).findByRole('button', { name: RED_BUTTON });

    await user.click(confirm);
    await settle();
    expect(closings).toEqual([]);

    passActivationDelay();
    await user.click(confirm);
    await dialogGone();
    expect(closings.map((request) => request.body)).toEqual([closingBody([HELENA])]);
  });

  it('rn020 outro 404 na leitura (não "Evento não encontrado"): "Tentar de novo", e o evento fica na lista', async () => {
    server.use(
      http.get(OPEN_EXAMS_URL, ({ request }) =>
        new URL(request.url).searchParams.has('include')
          ? HttpResponse.json({ message: 'Not Found' }, { status: 404 })
          : undefined,
      ),
    );
    const { user } = await openEvents();
    const first = await openFirstStep(user);
    const eventReads = recordEventReads();
    const dialog = await toSecondStep(user, first);
    await within(dialog).findByRole('button', { name: 'Tentar de novo' });
    expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Tentar de novo', 'Cancelar']);
    await settle();
    expect(eventReads).toEqual([]);
    expect(statusButton()).not.toBeNull();
  });

  it('rn020 404 da leitura na página de Eventos: uma leitura só e no máximo uma releitura dos eventos (sem laço)', async () => {
    const reads = recordMarkedReads();
    const { user } = await openEvents();
    const first = await openFirstStep(user);
    deleteOpenEvent();
    const eventReads = recordEventReads();
    const dialog = await toSecondStep(user, first);
    await within(dialog).findByRole('alert');
    await settle();
    await settle();
    expect(reads).toHaveLength(1);
    expect(eventReads.length).toBeGreaterThan(0);
    expect(eventReads.length).toBeLessThanOrEqual(2);
    expect(reactWarnings()).toEqual([]);
  });

  describe('Dia do exame (§ 6.3)', () => {
    async function openExamDay() {
      const result = await renderApp({ route: '/dia-do-exame', signedInAs: 'examiner' });
      await screen.findByRole('table', { name: 'Alunos do evento' });
      return result;
    }

    it('rn020 404 da leitura: a mensagem, só "Fechar" com o foco, sem laço de leitura; ao fechar, o foco vai ao título', async () => {
      const reads = recordMarkedReads();
      const plainReads = recordPlainExamReads();
      const { user } = await openExamDay();
      const first = await openFirstStep(user);
      deleteOpenEvent();
      const plainBefore = plainReads.length;
      const dialog = await toSecondStep(user, first);

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Evento não encontrado');
      expect(buttonTexts(dialog)).toEqual(['[Fechar]', 'Fechar']);
      await expectFocusOn(visibleClose(dialog));
      await settle();
      await settle();
      expect(reads).toHaveLength(1);
      expect(plainReads.length - plainBefore).toBeLessThanOrEqual(2);

      passActivationDelay();
      await user.click(visibleClose(dialog)!);
      await dialogGone();
      await expectFocusOn(screen.getByRole('heading', { level: 1, name: 'Dia do exame' }));
      expect(reactWarnings()).toEqual([]);
    });

    it('rn020 Esc enquanto a lista carrega e o 404 chega depois de a janela sair: o foco vai ao título', async () => {
      const held = holdTheList();
      const { user } = await openExamDay();
      const first = await openFirstStep(user);
      await toSecondStep(user, first);
      deleteOpenEvent();
      await user.keyboard('{Escape}');
      await dialogGone();
      expect(statusButton()).toHaveFocus();

      held.release();
      await waitFor(() => {
        expect(statusButton()).toBeNull();
      });
      await expectFocusOn(screen.getByRole('heading', { level: 1, name: 'Dia do exame' }));
    });
  });
});
