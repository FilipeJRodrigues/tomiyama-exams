/**
 * QA do #198 (etapa 2, reteste): para onde vai o foco de um "Confirmar presença" recusado
 * (§ 6.3, § 6.7, RN005), além dos testes do `frontend` e das regressões: cartões a 320 e 390 px,
 * corridas com a recarga da recusa ainda a caminho (aviso fechado, foco levado à busca, outra
 * confirmação, evento encerrado por outro examinador) e o foco que um navegador real tira do
 * botão desabilitado enquanto ele carrega (quando o botão sai da tela ou vira o link).
 */
import type { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';

const OPEN = MOCK_EVENT_IDS.open;
const CLOSED = MOCK_EVENT_IDS.closed;
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const OPEN_EXAMS_URL = `${TEST_API_URL}/events/${OPEN}/exams`;
const STUDENTS_URL = `${TEST_API_URL}/students`;
const EVENTS_URL = `${TEST_API_URL}/events`;
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const TITLE = 'Dia do exame';
const CARLA_CONFIRM = 'Confirmar presença de Carla Mendes';
const CARLA_LINK = 'Abrir exame de Carla Mendes no evento Exame março/2026';

let db: MockDb;

function gate() {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    wait,
    release: () => {
      open();
    },
  };
}

/** Carla gets an exam in progress in the closed event (a copy of Helena's). */
function holdCarlaInClosed() {
  const template = db.exams.find((exam) => exam.status === 'IN_PROGRESS')!;
  db.exams.push({
    ...template,
    id: `exame-${CARLA}-${CLOSED}`,
    event_id: CLOSED,
    student_id: CARLA,
  });
}

/** Carla is no longer eligible for the API (400 on the confirmation). */
function carlaNoLongerEligible() {
  const carla = db.students.find((item) => item.student.id === CARLA)!;
  carla.eligibility = {
    ...carla.eligibility,
    eligible: false,
    reasons: ['Carência mínima não cumprida'],
  };
}

function filterRadio(name: RegExp) {
  return within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' })).getByRole('radio', {
    name,
  });
}

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: TITLE });
}

/** Where the focus is, for the failure message. */
function focused(): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'body';
  const name = active.getAttribute('aria-label') ?? active.textContent.trim();
  return `${active.tagName.toLowerCase()} "${name}"`;
}

/** See `ExamDayPage.focus-rule.test.tsx`: what a real browser does with a disabled button. */
function dropFocusToBody() {
  act(() => {
    const temp = document.createElement('div');
    temp.tabIndex = -1;
    document.body.append(temp);
    temp.focus();
    temp.remove();
  });
}

async function settle(queryClient: QueryClient) {
  await waitFor(() => {
    expect(queryClient.isFetching() + queryClient.isMutating()).toBe(0);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** The students read is held from now on until `release()` (the reload of a refusal). */
function holdStudentsReload() {
  const hold = gate();
  server.use(
    http.get(STUDENTS_URL, async () => {
      await hold.wait;
      return undefined;
    }),
  );
  return hold;
}

describe('QA #198: foco do "Confirmar presença" recusado', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn005 cartões a 320 px, "Todos": a recusa 400 tira o botão do cartão; o foco vai ao título', async () => {
    setViewportWidth(320);
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('list', { name: LIST });
    carlaNoLongerEligible();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Não foi possível confirmar a presença de Carla Mendes',
    );
    await settle(queryClient);
    expect(screen.getByRole('heading', { name: 'Carla Mendes' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: CARLA_CONFIRM })).toBeNull();
    await waitFor(() => {
      expect(focused()).toBe(`h1 "${TITLE}"`);
    });
  });

  it('rn005 cartões a 320 px, "Elegíveis": a recusa 409 do aluno preso tira o cartão; o foco vai ao título', async () => {
    setViewportWidth(320);
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('list', { name: LIST });
    await user.click(filterRadio(/^Elegíveis/));
    holdCarlaInClosed();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    await screen.findByRole('alert');
    await settle(queryClient);
    expect(screen.queryByRole('heading', { name: 'Carla Mendes' })).toBeNull();
    await waitFor(() => {
      expect(focused()).toBe(`h1 "${TITLE}"`);
    });
  });

  it('rn005 cartões a 390 px, "Todos": a recusa 409 do aluno preso leva o foco ao "Abrir exame" do outro evento', async () => {
    setViewportWidth(390);
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('list', { name: LIST });
    holdCarlaInClosed();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    await screen.findByRole('alert');
    await settle(queryClient);
    const link = await screen.findByRole('link', { name: CARLA_LINK });
    await waitFor(() => {
      expect(link).toHaveFocus();
    });
  });

  it('rn005 o aviso de recusa é fechado antes do fim da recarga: o foco fica no título, nunca no body', async () => {
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    await user.click(filterRadio(/^Elegíveis/));
    holdCarlaInClosed();
    const hold = holdStudentsReload();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Fechar aviso' }));
    await waitFor(() => {
      expect(title()).toHaveFocus();
    });

    hold.release();
    await settle(queryClient);
    expect(screen.queryByRole('rowheader', { name: 'Carla Mendes' })).toBeNull();
    expect(focused()).toBe(`h1 "${TITLE}"`);
  });

  it('rn005 o examinador vai à busca antes do fim da recarga: o "Abrir exame" do outro evento não puxa o foco', async () => {
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    holdCarlaInClosed();
    const hold = holdStudentsReload();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    await screen.findByRole('alert');
    const search = screen.getByRole('searchbox', { name: 'Buscar por nome' });
    await user.click(search);

    hold.release();
    await settle(queryClient);
    expect(await screen.findByRole('link', { name: CARLA_LINK })).not.toHaveFocus();
    expect(search).toHaveFocus();
  });

  it('rn005 o examinador vai à busca antes do fim da recarga: a linha que sai do filtro não puxa o foco ao título', async () => {
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    await user.click(filterRadio(/^Elegíveis/));
    holdCarlaInClosed();
    const hold = holdStudentsReload();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    await screen.findByRole('alert');
    const search = screen.getByRole('searchbox', { name: 'Buscar por nome' });
    await user.click(search);

    hold.release();
    await settle(queryClient);
    expect(screen.queryByRole('rowheader', { name: 'Carla Mendes' })).toBeNull();
    expect(search).toHaveFocus();
  });

  it('rn005 outra confirmação começa antes do fim da recarga: o foco segue a nova, não vai ao título', async () => {
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    await user.click(filterRadio(/^Elegíveis/));
    holdCarlaInClosed();
    const hold = holdStudentsReload();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Confirmar presença de Ana Souza' }));
    const link = await screen.findByRole('link', { name: 'Abrir exame de Ana Souza' });
    await waitFor(() => {
      expect(link).toHaveFocus();
    });

    hold.release();
    await settle(queryClient);
    expect(screen.queryByRole('rowheader', { name: 'Carla Mendes' })).toBeNull();
    expect(focused()).toBe('a "Abrir exame de Ana Souza"');
  });

  it('rn016 o evento foi encerrado por outro examinador: espera a recarga dos eventos e leva o foco ao título', async () => {
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    db.events = db.events.map((event) =>
      event.id === OPEN ? { ...event, status: 'CLOSED' as const } : event,
    );
    const hold = gate();
    // The students and the exams answer after a short wait, as over a real network: the
    // instant answers of the mock may end before the screen passes `eventsReloading` down
    // (a render later), which no real request does (QA #198, observation of the report).
    server.use(
      http.get(EVENTS_URL, async () => {
        await hold.wait;
        return undefined;
      }),
      http.get(STUDENTS_URL, async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return undefined;
      }),
      http.get(OPEN_EXAMS_URL, async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return undefined;
      }),
    );
    const button = screen.getByRole('button', { name: 'Confirmar presença de Ana Souza' });
    await user.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Evento encerrado');
    // The students and the exams are read again; the events list is still on its way.
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(1);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(button).toBeInTheDocument();
    expect(button).toHaveFocus();

    hold.release();
    await settle(queryClient);
    expect(screen.queryByRole('button', { name: /^Confirmar presença/ })).toBeNull();
    expect(screen.getByRole('note')).toHaveTextContent('Evento encerrado');
    await waitFor(() => {
      expect(focused()).toBe(`h1 "${TITLE}"`);
    });
  });

  it('rn005 navegador real, foco caído no body enquanto carrega: o aluno preso leva o foco ao "Abrir exame" do outro evento', async () => {
    const hold = gate();
    server.use(
      http.post(OPEN_EXAMS_URL, async () => {
        await hold.wait;
        return undefined;
      }),
    );
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    holdCarlaInClosed();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    dropFocusToBody();
    hold.release();
    await screen.findByRole('alert');
    await settle(queryClient);
    const link = await screen.findByRole('link', { name: CARLA_LINK });
    await waitFor(() => {
      expect(link).toHaveFocus();
    });
  });

  it('rn005 navegador real, foco caído no body enquanto carrega: a linha que sai de "Elegíveis" leva o foco ao título', async () => {
    const hold = gate();
    server.use(
      http.post(OPEN_EXAMS_URL, async () => {
        await hold.wait;
        return undefined;
      }),
    );
    const { user, queryClient } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    await user.click(filterRadio(/^Elegíveis/));
    holdCarlaInClosed();
    await user.click(screen.getByRole('button', { name: CARLA_CONFIRM }));
    dropFocusToBody();
    hold.release();
    await screen.findByRole('alert');
    await settle(queryClient);
    await waitFor(() => {
      expect(focused()).toBe(`h1 "${TITLE}"`);
    });
  });
});
