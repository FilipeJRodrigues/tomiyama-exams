/**
 * Events screen (§ 6.5, § 6.7): the focus never falls on the page when the list takes away the
 * element that had it. A reload of the list (window focus) without an event another examiner
 * deleted, the last event gone, or a change of layout that leaves the table region with no
 * counterpart in the cards: the focus goes to the title "Eventos". A row that stays keeps its
 * focus, a row button finds its card after the change of layout, and a focus the examiner put
 * elsewhere (another control, the page) stays where it is. The 404 of the list of the closing
 * that arrives after its dialog closed is in `tests/regression/211-foco-perdido-404-lista-…`.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { mediaMatches, setViewportWidth } from '../../viewport';
import { EVENTS_URL, openEvents, rowNames } from './helpers';

const OPEN_NAME = 'Exame novembro/2026';
const CLOSED_NAME = 'Exame março/2026';

let db: MockDb;
let listReads: number;

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: 'Eventos' });
}

/** Another examiner deleted the event (and the exams under it). */
function deletedElsewhere(id: string): void {
  db.exams = db.exams.filter((exam) => exam.event_id !== id);
  db.events = db.events.filter((event) => event.id !== id);
}

/** The window gets the focus back: the list is read again; resolves once asked. */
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

/** The focus on the element, as the keyboard puts it there (a click would open a dialog). */
function focusOn(element: HTMLElement): void {
  act(() => {
    element.focus();
  });
  expect(element).toHaveFocus();
}

async function expectFocusOn(element: HTMLElement): Promise<void> {
  await waitFor(() => {
    expect(document.activeElement, 'o foco não se perde no body').not.toBe(document.body);
    expect(element).toHaveFocus();
  });
}

describe('events screen, the focus after the list changes (§ 6.7)', () => {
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

  it('a reload takes away the row with the focused button: the focus goes to the title', async () => {
    await openEvents();
    focusOn(screen.getByRole('button', { name: `Editar evento ${CLOSED_NAME}` }));
    deletedElsewhere(MOCK_EVENT_IDS.closed);

    await windowFocusBack();

    await waitFor(() => {
      expect(rowNames()).toEqual([OPEN_NAME]);
    });
    await expectFocusOn(title());
  });

  it('the row with the focus stays when another one leaves: the focus stays on its button', async () => {
    await openEvents();
    const button = screen.getByRole('button', { name: `Excluir evento ${OPEN_NAME}` });
    focusOn(button);
    deletedElsewhere(MOCK_EVENT_IDS.closed);

    await windowFocusBack();

    await waitFor(() => {
      expect(rowNames()).toEqual([OPEN_NAME]);
    });
    expect(button).toHaveFocus();
  });

  it('a focus the examiner moved to "Novo evento" stays when the row it left goes away', async () => {
    await openEvents();
    focusOn(screen.getByRole('button', { name: `Reabrir evento ${CLOSED_NAME}` }));
    const newEvent = screen.getByRole('button', { name: 'Novo evento' });
    focusOn(newEvent);
    deletedElsewhere(MOCK_EVENT_IDS.closed);

    await windowFocusBack();

    await waitFor(() => {
      expect(rowNames()).toEqual([OPEN_NAME]);
    });
    expect(newEvent).toHaveFocus();
  });

  it('a focus the examiner took off the list (a click on the page) is not moved to the title', async () => {
    await openEvents();
    const button = screen.getByRole('button', { name: `Editar evento ${CLOSED_NAME}` });
    focusOn(button);
    act(() => {
      button.blur();
    });
    expect(document.activeElement).toBe(document.body);
    deletedElsewhere(MOCK_EVENT_IDS.closed);

    await windowFocusBack();

    await waitFor(() => {
      expect(rowNames()).toEqual([OPEN_NAME]);
    });
    expect(title()).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it('the last events leave with the focus on the table region: the focus goes to the title', async () => {
    await openEvents();
    focusOn(screen.getByRole('region', { name: 'Lista de eventos' }));
    deletedElsewhere(MOCK_EVENT_IDS.open);
    deletedElsewhere(MOCK_EVENT_IDS.closed);

    await windowFocusBack();

    expect(await screen.findByText('Nenhum evento cadastrado.')).toBeInTheDocument();
    await expectFocusOn(title());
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

describe('events screen, the focus after the layout changes (§ 6.7)', () => {
  beforeEach(() => {
    db = createMockDb();
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    stubMatchMedia();
  });

  afterEach(() => {
    if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  });

  it('a row button goes on to the same button of the card, not to the title', async () => {
    await openEvents();
    focusOn(screen.getByRole('button', { name: `Excluir evento ${CLOSED_NAME}` }));

    resizeTo(390);

    const list = await screen.findByRole('list', { name: 'Eventos' });
    const card = within(list).getAllByRole('listitem')[1] as HTMLElement;
    await expectFocusOn(
      within(card).getByRole('button', { name: `Excluir evento ${CLOSED_NAME}` }),
    );
  });

  it('the table region, which the cards do not have: the focus goes to the title', async () => {
    await openEvents();
    focusOn(screen.getByRole('region', { name: 'Lista de eventos' }));

    resizeTo(390);

    await screen.findByRole('list', { name: 'Eventos' });
    expect(screen.queryByRole('region', { name: 'Lista de eventos' })).not.toBeInTheDocument();
    await expectFocusOn(title());
  });
});
