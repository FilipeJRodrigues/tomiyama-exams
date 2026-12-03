/**
 * QA do #198 (etapa 2, reteste): a contagem congelada da janela de encerrar e o 409 de exames
 * em andamento (§ 6.5, § 6.7, RN008a, RN016), além dos testes do `frontend` e das regressões:
 * nenhum aviso do React com o `setState` durante a renderização de `useEventInProgressCount`,
 * a troca de evento com a janela aberta, reabrir durante a saída, o foco que um navegador real
 * tira do "Encerrar" desabilitado enquanto envia, e reabrir depois do 409.
 */
import { focusManager, QueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { ExamEvent } from '../../../src/api/types';
import { AppProviders } from '../../../src/app/AppProviders';
import { createMockAuth } from '../../../src/auth/mockAuth';
import { ChangeEventStatusDialog } from '../../../src/features/events/ChangeEventStatusDialog';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { holdExitTransitions } from '../../exitTransitions';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { EVENTS_URL, decideInProgress, dialogGone, gate, makeEvent } from './helpers';

const OPEN = MOCK_EVENT_IDS.open;
const OPEN_NAME = 'Exame novembro/2026';
const REFUSAL_START = 'Não é possível encerrar o evento com exames em andamento.';
const REFUSAL = `${REFUSAL_START} Decida ou remova a presença de 1 aluno primeiro.`;
const QUESTION =
  'Encerrar o evento “Exame novembro/2026” (21/11/2026)? A presença e a marcação dos itens ficam bloqueadas. O evento pode ser reaberto depois.';
const OTHER_ID = '9a9a9a9a-1111-4222-8333-444455556666';
const OTHER_NAME = 'Exame dezembro/2026';
const OTHER_QUESTION =
  'Encerrar o evento “Exame dezembro/2026” (12/12/2026)? A presença e a marcação dos itens ficam bloqueadas. O evento pode ser reaberto depois.';
/** Warnings of React that point at a render loop or an update in the wrong place. */
const REACT_WARNINGS =
  /Too many re-renders|Maximum update depth|Cannot update a component|while rendering a different component|setState.*render/i;

let db: MockDb;
let consoleError: MockInstance;

function stored(id: string): ExamEvent {
  const event = db.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

/** The visible "Fechar" (the X of the title is also named "Fechar"). */
function visibleClose(dialog: HTMLElement): HTMLElement | undefined {
  return within(dialog)
    .queryAllByRole('button', { name: 'Fechar' })
    .find((button) => button.textContent.trim() === 'Fechar');
}

/** Another examiner confirms Ana in the open event: one more exam in progress there. */
function confirmAnaElsewhere() {
  const template = db.exams.find((exam) => exam.status !== 'IN_PROGRESS') ?? db.exams[0]!;
  db.exams.push({
    ...template,
    id: '6f2c8d1e-4b3a-4c5d-9e6f-0c1b2c3d4e01',
    event_id: OPEN,
    student_id: '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01',
    status: 'IN_PROGRESS',
    decided_by_id: null,
    decided_at: null,
  });
}

/**
 * What a real browser does when the focused button becomes disabled (focus fixup): the focus
 * goes to the body. jsdom ignores `blur()` on a disabled button (see `ExamDayPage.focus-rule`).
 */
function dropFocusToBody() {
  act(() => {
    const temp = document.createElement('div');
    temp.tabIndex = -1;
    document.body.append(temp);
    temp.focus();
    temp.remove();
  });
}

function reactWarnings(): string[] {
  return consoleError.mock.calls
    .map((call) => call.map(String).join(' '))
    .filter((text) => REACT_WARNINGS.test(text));
}

/** The dialog alone, with the event and `opened` controlled by the test (`rerender`). */
async function renderDialog(event: ExamEvent) {
  const auth = createMockAuth(null);
  await auth.signIn({ email: 'pessoa@example.com', password: 'senha-teste', role: 'examiner' });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  const user = userEvent.setup({ delay: null });
  const onClose = vi.fn();
  const view = (shown: ExamEvent, opened: boolean) => (
    <AppProviders auth={auth} apiUrl={TEST_API_URL} queryClient={queryClient}>
      <ChangeEventStatusDialog
        event={shown}
        opened={opened}
        fullScreen={false}
        onClose={onClose}
        onChanged={() => undefined}
        onClosed={() => undefined}
      />
    </AppProviders>
  );
  const rendered = render(view(event, true));
  const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
  return {
    user,
    dialog,
    onClose,
    show: (shown: ExamEvent, opened = true) => {
      rendered.rerender(view(shown, opened));
    },
  };
}

describe('QA #198: contagem congelada e 409 de exames em andamento na janela de encerrar', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    consoleError = vi.spyOn(console, 'error');
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  it('rn016 Dia do exame: contar, congelar com a lista relida e receber o 409, sem aviso do React', async () => {
    decideInProgress(db);
    const reads: string[] = [];
    server.use(
      http.get(`${EVENTS_URL}/${OPEN}/exams`, ({ request }) => {
        reads.push(request.url);
        return undefined;
      }),
    );
    const { user, queryClient } = await renderApp({
      route: '/dia-do-exame',
      signedInAs: 'examiner',
    });
    await screen.findByRole('table', { name: 'Alunos do evento' });
    const readsBefore = reads.length;
    await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    const confirm = await within(dialog).findByRole('button', { name: 'Encerrar' });
    expect(reads.length - readsBefore, 'uma leitura por abertura').toBe(1);
    await user.tab();
    expect(confirm).toHaveFocus();

    // Ana is confirmed elsewhere; the exam day's list (same cache) reloads on the window focus.
    confirmAnaElsewhere();
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    // The cache now has Ana in progress; the dialog keeps the count of the opening.
    expect(dialog).toHaveTextContent(QUESTION);
    expect(confirm).toHaveFocus();
    // The exam day shows Ana present now (its list was read again).
    expect(
      screen.getByRole('link', { name: 'Abrir exame de Ana Souza' }),
      'a lista do Dia do exame relê com a janela aberta',
    ).toBeInTheDocument();

    await user.keyboard('{Enter}');
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível encerrar');
    expect(alert).toHaveTextContent(REFUSAL);
    await waitFor(() => {
      expect(visibleClose(dialog)).toHaveFocus();
    });
    expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
    expect(stored(OPEN).status).toBe('OPEN');
    expect(reactWarnings()).toEqual([]);
  });

  it('rn016 navegador real: o "Encerrar" desabilitado perde o foco ao enviar; o 409 leva o foco ao "Fechar"', async () => {
    decideInProgress(db);
    const hold = gate();
    server.use(
      http.put(`${EVENTS_URL}/${OPEN}`, async () => {
        await hold.wait;
        return undefined;
      }),
    );
    const { user } = await renderApp({ route: '/eventos', signedInAs: 'examiner' });
    await user.click(await screen.findByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    await within(dialog).findByRole('button', { name: 'Encerrar' });
    await user.tab();
    await user.keyboard('{Enter}');
    confirmAnaElsewhere();
    dropFocusToBody();
    expect(document.body).toHaveFocus();

    hold.release();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(REFUSAL);
    await waitFor(() => {
      expect(visibleClose(dialog)).toHaveFocus();
    });
  });

  it('rn016 depois do 409, fechar e abrir de novo: sem o erro antigo, contagem nova (1), "Cancelar" e "Encerrar mesmo assim"', async () => {
    decideInProgress(db);
    server.use(
      http.get(`${EVENTS_URL}/${OPEN}/exams`, () => HttpResponse.json([]), { once: true }),
    );
    const { user, trigger } = await (async () => {
      const rendered = await renderApp({ route: '/eventos', signedInAs: 'examiner' });
      const button = await screen.findByRole('button', { name: `Encerrar evento ${OPEN_NAME}` });
      return { ...rendered, trigger: button };
    })();
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    confirmAnaElsewhere();
    await user.click(await within(dialog).findByRole('button', { name: 'Encerrar' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(REFUSAL);
    await user.click(visibleClose(dialog)!);
    await dialogGone();

    await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const again = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    await waitFor(() => {
      expect(again).toHaveTextContent(REFUSAL);
    });
    // One notice (the count of the new opening), not the old red error.
    const alerts = within(again).getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).not.toHaveTextContent('Não foi possível encerrar');
    expect(within(again).queryByRole('button', { name: 'Encerrar' })).toBeNull();
    // #211: the closing that removes the attendances is offered; the focus starts on "Cancelar".
    expect(within(again).getByRole('button', { name: 'Encerrar mesmo assim' })).toBeEnabled();
    await waitFor(() => {
      expect(within(again).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    });
    expect(reactWarnings()).toEqual([]);
  });

  it('rn016 o evento da janela muda com ela aberta: a contagem é a do evento novo, nos dois sentidos', async () => {
    // "Exame novembro/2026" has Helena in progress; "Exame dezembro/2026" has no exam.
    db.events.push(makeEvent(OTHER_ID, { name: OTHER_NAME, exam_date: '2026-12-12' }));
    const { dialog, show } = await renderDialog({ ...stored(OPEN) });
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });

    show({ ...stored(OTHER_ID) });
    const confirm = await within(dialog).findByRole('button', { name: 'Encerrar' });
    expect(confirm).toBeEnabled();
    expect(dialog).toHaveTextContent(OTHER_QUESTION);
    expect(dialog).not.toHaveTextContent(REFUSAL_START);

    show({ ...stored(OPEN) });
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });
    expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
    expect(dialog).not.toHaveTextContent(OTHER_QUESTION);
    expect(reactWarnings()).toEqual([]);
  });

  it('rn016 reabrir durante a saída conta de novo: decidido o exame, a pergunta e o "Encerrar"', async () => {
    const event = { ...stored(OPEN) };
    const { dialog, show } = await renderDialog(event);
    await waitFor(() => {
      expect(dialog).toHaveTextContent(REFUSAL);
    });
    const exit = holdExitTransitions();
    show(event, false);
    // Still fading out with the count of the opening.
    expect(screen.getByRole('dialog', { name: 'Encerrar evento' })).toHaveTextContent(REFUSAL);

    decideInProgress(db);
    show(event, true);
    exit.release();
    const again = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    expect(await within(again).findByRole('button', { name: 'Encerrar' })).toBeEnabled();
    expect(again).toHaveTextContent(QUESTION);
    expect(again).not.toHaveTextContent(REFUSAL_START);
    expect(reactWarnings()).toEqual([]);
  });

  it('rn016 a contagem falhou (500) e a confirmação seguiu: o 409 de exames em andamento deixa só "Fechar", com o foco', async () => {
    server.use(
      http.get(`${EVENTS_URL}/${OPEN}/exams`, () =>
        HttpResponse.json({ message: 'Erro no servidor. Tente de novo.' }, { status: 500 }),
      ),
    );
    const { user } = await renderApp({ route: '/eventos', signedInAs: 'examiner' });
    await user.click(await screen.findByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    const confirm = await within(dialog).findByRole('button', { name: 'Encerrar' });
    expect(dialog).toHaveTextContent(QUESTION);
    await user.tab();
    expect(confirm).toHaveFocus();
    await user.keyboard('{Enter}');

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível encerrar');
    expect(alert).toHaveTextContent(REFUSAL);
    expect(dialog).not.toHaveTextContent(QUESTION);
    expect(within(dialog).queryByRole('button', { name: 'Encerrar' })).toBeNull();
    await waitFor(() => {
      expect(visibleClose(dialog)).toHaveFocus();
    });
    expect(stored(OPEN).status).toBe('OPEN');
  });
});
