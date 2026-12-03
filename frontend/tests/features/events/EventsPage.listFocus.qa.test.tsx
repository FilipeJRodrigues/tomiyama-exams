/**
 * Events screen (§ 6.5, § 6.7, #211), the focus when the list takes away the element that had
 * it, beyond `EventsPage.listFocus.test.tsx` and the regression
 * `tests/regression/211-foco-perdido-404-lista-depois-de-fechar.test.tsx` (QA of the fix):
 * the 404 of the list of the closing in the cards of the phone (390 px); a focus the examiner
 * moved after the dialog closed ("Novo evento", the row of another event, another dialog) stays
 * where it is; and a reload that takes away the row of the dialog still open does not move the
 * focus out of the dialog, nor fight the focus the dialog gives back when it closes.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { mediaMatches, setViewportWidth } from '../../viewport';
import {
  CLOSING_FAKE_CLOCK,
  OPEN,
  OPEN_EXAMS_URL,
  OPEN_NAME,
  expectFocusOn,
  openFirstStep,
  recordClosings,
  toSecondStep,
} from './closingHelpers';
import { EVENTS_URL, ROUTE, dialogGone, gate, openEvents, rowNames } from './helpers';

const CLOSED_NAME = 'Exame março/2026';

let db: MockDb;

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: 'Eventos' });
}

function statusButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: `Encerrar evento ${OPEN_NAME}` });
}

/** Another examiner removes the attendances and deletes the open event. */
function openDeletedElsewhere(): void {
  db.exams = db.exams.filter((exam) => exam.event_id !== OPEN);
  db.events = db.events.filter((event) => event.id !== OPEN);
}

/** Holds the read of the list of the second step (`include=marked_count`) until `release()`. */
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

/** The second step with its list on its way, the event deleted meanwhile, then `Esc`. */
async function closeWhileTheListLoads(user: Parameters<typeof openFirstStep>[0]) {
  const first = await openFirstStep(user);
  await toSecondStep(user, first);
  openDeletedElsewhere();
  await user.keyboard('{Escape}');
  await dialogGone();
  expect(statusButton(), 'o foco volta ao botão da linha').toHaveFocus();
}

describe('QA #211: o foco quando a lista tira a linha com ele (§ 6.7)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn020 no celular (390 px, cartões): o 404 da lista depois de fechar leva o foco ao título', async () => {
    setViewportWidth(390);
    const held = holdTheList();
    const closings = recordClosings();
    const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('list', { name: 'Eventos' });
    await closeWhileTheListLoads(user);

    held.release();
    await waitFor(() => {
      expect(statusButton(), 'o cartão do evento excluído sai da lista').toBeNull();
    });
    await expectFocusOn(title());
    expect(screen.getByRole('list', { name: 'Eventos' })).toBeInTheDocument();
    expect(closings).toEqual([]);
  });

  it('rn020 o examinador levou o foco a "Novo evento" antes do 404: o foco fica lá', async () => {
    const held = holdTheList();
    const { user } = await openEvents();
    await closeWhileTheListLoads(user);
    const newEvent = screen.getByRole('button', { name: 'Novo evento' });
    act(() => {
      newEvent.focus();
    });

    held.release();
    await waitFor(() => {
      expect(statusButton()).toBeNull();
    });
    // A render later, the effect already ran: nothing took the focus away.
    await waitFor(() => {
      expect(rowNames()).toEqual([CLOSED_NAME]);
    });
    expect(newEvent).toHaveFocus();
    expect(title()).not.toHaveFocus();
  });

  it('rn020 o examinador foi com Tab a outro botão da linha antes do 404: o foco vai ao título', async () => {
    const held = holdTheList();
    const { user } = await openEvents();
    await closeWhileTheListLoads(user);
    // "Excluir evento …" of the same row: also leaves with the row.
    await user.tab();
    expect(screen.getByRole('button', { name: `Excluir evento ${OPEN_NAME}` })).toHaveFocus();

    held.release();
    await waitFor(() => {
      expect(statusButton()).toBeNull();
    });
    await expectFocusOn(title());
  });

  it('rn020 o examinador foi ao botão de outro evento antes do 404: o foco fica nele', async () => {
    const held = holdTheList();
    const { user } = await openEvents();
    await closeWhileTheListLoads(user);
    const other = screen.getByRole('button', { name: `Editar evento ${CLOSED_NAME}` });
    act(() => {
      other.focus();
    });

    held.release();
    await waitFor(() => {
      expect(rowNames()).toEqual([CLOSED_NAME]);
    });
    expect(other).toHaveFocus();
  });

  it('rn020 o examinador abriu a edição de outro evento antes do 404: o foco fica na janela e volta à linha dela', async () => {
    const held = holdTheList();
    const { user } = await openEvents();
    await closeWhileTheListLoads(user);
    await user.click(screen.getByRole('button', { name: `Editar evento ${CLOSED_NAME}` }));
    const editor = await screen.findByRole('dialog', { name: 'Editar evento' });
    const name = within(editor).getByLabelText(/^Nome/);
    await waitFor(() => {
      expect(name).toHaveFocus();
    });

    held.release();
    await waitFor(() => {
      expect(rowNames()).toEqual([CLOSED_NAME]);
    });
    expect(name, 'o 404 não tira o foco da janela aberta').toHaveFocus();

    await user.keyboard('{Escape}');
    await dialogGone();
    await expectFocusOn(screen.getByRole('button', { name: `Editar evento ${CLOSED_NAME}` }));
  });
});

type Listener = (event: { matches: boolean; media: string }) => void;
let listeners: { query: string; listener: Listener }[] = [];
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

/** A `matchMedia` that keeps its listeners, so the width can cross the breakpoint mid-test. */
function stubMatchMedia(): void {
  listeners = [];
  window.matchMedia = ((query: string) => ({
    matches: mediaMatches(query),
    media: query,
    onchange: null,
    addListener: (listener: Listener) => {
      listeners.push({ query, listener });
    },
    removeListener: () => undefined,
    addEventListener: (_type: string, listener: Listener) => {
      listeners.push({ query, listener });
    },
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function resizeTo(width: number): void {
  setViewportWidth(width);
  act(() => {
    for (const { query, listener } of listeners) {
      listener({ matches: mediaMatches(query), media: query });
    }
  });
}

describe('QA #211: troca de layout e 404 da lista, os dois efeitos juntos (§ 6.7)', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    stubMatchMedia();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  });

  it('rn020 zoom de 200% antes do 404: o foco segue ao botão do cartão e, com o 404, vai ao título', async () => {
    const held = holdTheList();
    const { user } = await openEvents();
    await closeWhileTheListLoads(user);

    resizeTo(390);
    const list = await screen.findByRole('list', { name: 'Eventos' });
    await expectFocusOn(within(list).getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));

    held.release();
    await waitFor(() => {
      expect(statusButton()).toBeNull();
    });
    await expectFocusOn(title());
  });

  it('rn020 o 404 tira a linha e depois a largura volta à da tabela: o foco fica no título', async () => {
    setViewportWidth(390);
    const held = holdTheList();
    const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('list', { name: 'Eventos' });
    await closeWhileTheListLoads(user);

    held.release();
    await waitFor(() => {
      expect(statusButton()).toBeNull();
    });
    await expectFocusOn(title());

    resizeTo(1280);
    await screen.findByRole('table', { name: 'Eventos' });
    await expectFocusOn(title());
  });
});

describe('QA #211: recarga com a janela de outro evento aberta (§ 6.7)', () => {
  let listReads: number;

  beforeEach(() => {
    db = createMockDb();
    listReads = 0;
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    server.use(
      http.get(EVENTS_URL, () => {
        listReads += 1;
        return undefined;
      }),
    );
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
  });

  async function windowFocusBack(): Promise<void> {
    const before = listReads;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => {
      expect(listReads).toBeGreaterThan(before);
    });
  }

  function closedDeletedElsewhere(): void {
    db.exams = db.exams.filter((exam) => exam.event_id !== MOCK_EVENT_IDS.closed);
    db.events = db.events.filter((event) => event.id !== MOCK_EVENT_IDS.closed);
  }

  it('a edição aberta e a linha dela sai numa recarga: o foco fica na janela; ao fechar, vai a "Novo evento"', async () => {
    const { user } = await openEvents();
    await user.click(screen.getByRole('button', { name: `Editar evento ${CLOSED_NAME}` }));
    const editor = await screen.findByRole('dialog', { name: 'Editar evento' });
    const name = within(editor).getByLabelText(/^Nome/);
    await waitFor(() => {
      expect(name).toHaveFocus();
    });
    closedDeletedElsewhere();

    await windowFocusBack();
    await waitFor(() => {
      expect(rowNames()).toEqual([OPEN_NAME]);
    });
    expect(name).toHaveFocus();

    await user.keyboard('{Escape}');
    await dialogGone();
    await expectFocusOn(screen.getByRole('button', { name: 'Novo evento' }));
  });

  it('a exclusão aberta e a linha dela sai numa recarga: o foco fica na janela; ao fechar, vai ao título', async () => {
    const { user } = await openEvents();
    await user.click(screen.getByRole('button', { name: `Excluir evento ${CLOSED_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Excluir evento' });
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    const focused = document.activeElement;
    closedDeletedElsewhere();

    await windowFocusBack();
    await waitFor(() => {
      expect(rowNames()).toEqual([OPEN_NAME]);
    });
    expect(document.activeElement).toBe(focused);

    await user.keyboard('{Escape}');
    await dialogGone();
    await expectFocusOn(title());
  });

  it('"Encerrar" aberto e a linha dele sai numa recarga: o foco fica na janela; ao fechar, vai ao título', async () => {
    const { user } = await openEvents();
    await user.click(screen.getByRole('button', { name: `Encerrar evento ${OPEN_NAME}` }));
    const dialog = await screen.findByRole('dialog', { name: 'Encerrar evento' });
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    const focused = document.activeElement;
    db.events = db.events.filter((event) => event.id !== MOCK_EVENT_IDS.open);

    await windowFocusBack();
    await waitFor(() => {
      expect(rowNames()).toEqual([CLOSED_NAME]);
    });
    expect(document.activeElement).toBe(focused);

    await user.keyboard('{Escape}');
    await dialogGone();
    await expectFocusOn(title());
  });
});
