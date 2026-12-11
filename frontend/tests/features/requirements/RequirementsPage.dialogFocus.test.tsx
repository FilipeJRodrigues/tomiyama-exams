/**
 * Requirements screen (§ 6.5, § 6.7, #144 step 4c): while a dialog is open, no effect of the page
 * moves the focus; the dialog gives it back when it closes. The cases where the focus would go
 * behind the dialog while its request is on its way are in
 * `tests/regression/144-foco-atras-da-janela-troca-de-perfil.test.tsx`; here is where the focus
 * goes once the dialog closes after the profile shown changed (the button that opened it may be
 * gone), and the other effects of the page that move the focus: the change of layout (table and
 * cards) and the end of the reads after "Tentar de novo".
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MOCK_PROFILE_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { mediaMatches, setViewportWidth } from '../../viewport';
import { REQUIREMENTS_URL, openRequirements, replaceText } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;
const NOT_FOUND = 'Perfil de requisitos não encontrado';
const ITEMS_DELETING = 'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.';
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const REQUIREMENTS_ERROR = 'Não foi possível carregar os requisitos';

let db: MockDb;

function profileSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'Perfil de requisitos' });
}

function profileState(): HTMLElement {
  const box = document.querySelector<HTMLElement>('[data-profile-state]');
  if (!box) throw new Error('sem o estado do perfil');
  return box;
}

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: 'Requisitos' });
}

async function dialogGone() {
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
}

/** Where the focus is: inside the open dialog, lost on the page, or on something behind it. */
function focusPlace(dialog: HTMLElement): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'perdido';
  if (dialog.contains(active)) return 'na janela';
  return `atrás da janela: ${active.tagName} "${active.textContent.slice(0, 40)}"`;
}

/** Opens the screen on "Perfil do Sensei" (ready: its items may be changed by any examiner). */
async function openSensei(role: 'master' | 'examiner'): Promise<UserEvent> {
  const { user } = await renderApp({ route: '/requisitos', signedInAs: role });
  await screen.findByRole('table', { name: 'Requisitos' });
  await screen.findByRole('button', { name: 'Novo perfil' });
  await waitFor(() => {
    expect(Array.from(profileSelect().options).map((option) => option.textContent)).toContain(
      'Perfil do Sensei',
    );
  });
  await user.selectOptions(profileSelect(), 'Perfil do Sensei');
  await screen.findByRole('button', { name: 'Novo requisito' });
  return user;
}

/** "Perfil do Sensei" being deleted on the server (another examiner asked for it). */
function senseiDeletedByAnother() {
  const profile = db.requirementProfiles.find((item) => item.id === SENSEI);
  if (!profile) throw new Error('sem o perfil do Sensei');
  Object.assign(profile, {
    status: 'DELETING',
    delete_updated_at: '2026-12-11T12:00:00+00:00',
    delete_stalled: false,
  });
}

function windowRefocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

/**
 * jsdom does not apply the HTML "focus fixup" rule: in a browser, a focused button that becomes
 * disabled (Mantine's `loading`) loses the focus to the body. This does the same here.
 */
function emulateFocusFixup(): () => void {
  const observer = new MutationObserver(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLButtonElement) || !active.disabled) return;
    const temp = document.createElement('div');
    temp.tabIndex = -1;
    document.body.append(temp);
    temp.focus();
    temp.remove();
  });
  observer.observe(document.body, {
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  });
  return () => {
    observer.disconnect();
  };
}

/** Holds the next answers of a route until `open()`; then the mock answers (or `answer`). */
function hold(
  method: 'get' | 'post' | 'put' | 'delete',
  url: string,
  answer?: () => Response,
): { open: () => void } {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  server.use(
    http[method](url, async () => {
      await gate;
      return answer ? answer() : undefined;
    }),
  );
  return {
    open: () => {
      open();
    },
  };
}

/** "Novo requisito" filled in, as far as the API is concerned. */
async function fillNew(user: UserEvent, dialog: HTMLElement) {
  await user.selectOptions(within(dialog).getByRole('combobox', { name: /^Tipo/ }), 'Teórico');
  await replaceText(
    user,
    within(dialog).getByRole('textbox', { name: /^Categoria/ }),
    'Vocabulário',
  );
  await replaceText(
    user,
    within(dialog).getByRole('textbox', { name: /^Descrição/ }),
    'Golpe novo',
  );
}

/** Sends "Novo requisito" while the profile goes away (404), and waits for the refusal. */
async function newRequirementRefused(user: UserEvent): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: 'Novo requisito' }));
  const dialog = await screen.findByRole('dialog', { name: 'Novo requisito' });
  await fillNew(user, dialog);
  // Another examiner deleted the profile: the POST answers 404.
  db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== SENSEI);
  const request = hold('post', REQUIREMENTS_URL);
  await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
  await waitFor(() => {
    expect(within(dialog).getByRole('button', { name: 'Salvar' })).toBeDisabled();
  });
  request.open();
  await within(dialog).findByText(NOT_FOUND);
  await waitFor(() => {
    expect(profileSelect()).toHaveValue('main');
  });
  expect(focusPlace(dialog)).not.toMatch(/^atrás/);
  return dialog;
}

describe('requirements screen: a dialog open when the profile shown changes gives the focus back when it closes (§ 6.7)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
    focusManager.setFocused(undefined);
  });

  it('rn017 "Novo requisito" after the 404 (the screen on the main profile, read only for an examiner): closed, the focus goes to the title', async () => {
    const user = await openSensei('examiner');
    const dialog = await newRequirementRefused(user);
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    // "Novo requisito" is not offered on the main profile to who is not the master.
    expect(screen.queryByRole('button', { name: 'Novo requisito' })).toBeNull();
    expect(title()).toHaveFocus();
  });

  it('rn017 "Novo requisito" after the 404, as the master (the main profile is his to change): closed, the focus goes back to "Novo requisito"', async () => {
    const user = await openSensei('master');
    const dialog = await newRequirementRefused(user);
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    expect(screen.getByRole('button', { name: 'Novo requisito' })).toHaveFocus();
  });

  it('rn017 "Editar requisito" after the 409 of the profile being deleted: closed, the focus goes to the title (the row buttons are gone)', async () => {
    const user = await openSensei('examiner');
    const [edit] = screen.getAllByRole('button', { name: /^Editar / });
    if (!edit) throw new Error('sem o botão Editar');
    await user.click(edit);
    const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
    senseiDeletedByAnother();
    const request = hold('put', `${REQUIREMENTS_URL}/:id`);
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Salvar' })).toBeDisabled();
    });
    request.open();
    await within(dialog).findByText(ITEMS_DELETING);
    await waitFor(() => {
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
    });
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);

    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    expect(screen.queryByRole('button', { name: /^Editar / })).toBeNull();
    expect(title()).toHaveFocus();
  });

  it('rn017 "Excluir requisito" after the 409 of the profile being deleted: closed, the focus goes to the title (the row buttons are gone)', async () => {
    const user = await openSensei('examiner');
    const [remove] = screen.getAllByRole('button', { name: /^Excluir .+/ });
    if (!remove) throw new Error('sem o botão Excluir do item');
    await user.click(remove);
    const dialog = await screen.findByRole('dialog', { name: 'Excluir requisito' });
    senseiDeletedByAnother();
    const request = hold('delete', `${REQUIREMENTS_URL}/:id`);
    const confirm = within(dialog).getByRole('button', { name: 'Excluir' });
    await user.click(confirm);
    await waitFor(() => {
      expect(confirm).toBeDisabled();
    });
    request.open();
    await within(dialog).findByText(ITEMS_DELETING);
    await waitFor(() => {
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
    });
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);

    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    expect(screen.queryByRole('button', { name: /^Excluir .+/ })).toBeNull();
    expect(title()).toHaveFocus();
  });

  it('rn017 "Novo perfil" while the deletion asked here ends: after the refusal (503) the focus is on the name, and closed, back on "Novo perfil"', async () => {
    // 2 profiles: "Novo perfil" stays offered while "Perfil do Sensei" is being deleted.
    db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== SUMMER);
    db.requirements = db.requirements.filter((item) => item.profile_id !== SUMMER);
    const user = await openSensei('examiner');
    await user.click(screen.getByRole('button', { name: 'Excluir' }));
    const confirm = await screen.findByRole('dialog', { name: 'Excluir perfil' });
    await user.click(within(confirm).getByRole('button', { name: 'Excluir perfil' }));
    await dialogGone();
    await within(profileState()).findByText('Excluindo…');

    await user.click(screen.getByRole('button', { name: 'Novo perfil' }));
    const dialog = await screen.findByRole('dialog', { name: 'Novo perfil' });
    const name = within(dialog).getByRole('textbox', { name: /Nome/ });
    await replaceText(user, name, 'Inverno');
    const request = hold('post', PROFILES_URL, () =>
      HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Criar perfil' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Criar perfil' })).toBeDisabled();
    });
    db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== SENSEI);
    windowRefocus();
    await screen.findByText('Perfil “Perfil do Sensei” excluído.');
    expect(profileSelect()).not.toHaveFocus();

    request.open();
    await within(dialog).findByText(SYSTEM_BUSY);
    // The dialog's own rule: a lost focus goes to the field the refusal is about.
    await waitFor(() => {
      expect(name).toHaveFocus();
    });

    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    expect(screen.getByRole('button', { name: 'Novo perfil' })).toHaveFocus();
  });
});

type Listener = (event: { matches: boolean; media: string }) => void;

describe('requirements screen: a change of layout with a dialog open does not take the focus behind it (§ 6.7)', () => {
  let listeners: { query: string; listener: Listener }[] = [];
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  let stopFixup: () => void = () => undefined;

  function stubMatchMedia() {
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

  function resizeTo(width: number) {
    setViewportWidth(width);
    act(() => {
      for (const { query, listener } of listeners) {
        listener({ matches: mediaMatches(query), media: query });
      }
    });
  }

  beforeEach(() => {
    stubMatchMedia();
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db: createMockDb() }));
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
    if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  });

  it('the table turns into cards while the item is on its way: the focus stays in the dialog, and goes to the row once it closes', async () => {
    const { user } = await openRequirements();
    await user.click(screen.getByRole('button', { name: 'Editar Osoto gari' }));
    const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
    const request = hold('put', `${REQUIREMENTS_URL}/:id`);
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Salvar' })).toBeDisabled();
    });

    resizeTo(390);
    expect(await screen.findByRole('list', { name: 'Requisitos' })).toBeInTheDocument();
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);

    request.open();
    await dialogGone();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Editar Osoto gari' })).toHaveFocus();
    });
  });
});

describe('requirements screen: "Tentar de novo" whose reads end with a dialog open (§ 6.7)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db: createMockDb() }));
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
  });

  it('the list comes while "Novo requisito" is on its way: the focus does not go to the title behind the dialog; closed, it goes to the new row', async () => {
    let reads = 0;
    server.use(
      http.get(REQUIREMENTS_URL, () => {
        reads += 1;
        return reads === 1
          ? HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 })
          : undefined;
      }),
    );
    const { user } = await renderApp({ route: '/requisitos', signedInAs: 'master' });
    const error = (await screen.findByText(REQUIREMENTS_ERROR)).closest<HTMLElement>(
      '[role="alert"]',
    );
    if (!error) throw new Error('sem o erro dos requisitos');
    const list = hold('get', REQUIREMENTS_URL);
    within(error).getByRole('button', { name: 'Tentar de novo' }).focus();
    await user.keyboard('{Enter}');
    await screen.findByText('Carregando requisitos…');

    await user.click(screen.getByRole('button', { name: 'Novo requisito' }));
    const dialog = await screen.findByRole('dialog', { name: 'Novo requisito' });
    await fillNew(user, dialog);
    const request = hold('post', REQUIREMENTS_URL);
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Salvar' })).toBeDisabled();
    });

    list.open();
    await screen.findByRole('table', { name: 'Requisitos' });
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);
    expect(title()).not.toHaveFocus();

    request.open();
    await dialogGone();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Editar Golpe novo' })).toHaveFocus();
    });
  });
});
