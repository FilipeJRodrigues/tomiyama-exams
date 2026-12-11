/**
 * QA da etapa 4c do #144, reteste da correção ece136f (§ 6.5, § 6.7): o foco nas janelas da tela
 * de Requisitos na troca de layout com a janela aberta (parada, a caminho ou saindo) e depois
 * dela, já fechada; o "Tentar de novo" dos perfis que termina com uma janela aberta; e a recusa
 * de "Renomear perfil" como referência do foco que volta à janela. O foco perdido depois de uma
 * recusa em "Novo/Editar requisito" e "Excluir requisito" está em
 * `tests/regression/144-foco-perdido-apos-recusa-janelas-de-requisito.test.tsx`.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createMockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { mediaMatches, setViewportWidth } from '../../viewport';
import { REQUIREMENTS_URL, replaceText } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';

type Listener = (event: { matches: boolean; media: string }) => void;
let listeners: { query: string; listener: Listener }[] = [];
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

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

function profileSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'Perfil de requisitos' });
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
  const name = active.getAttribute('aria-label') ?? active.textContent;
  return `atrás da janela: ${active.tagName} "${name.slice(0, 40)}"`;
}

/** jsdom has no "focus fixup": a focused button that becomes disabled drops the focus. */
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

/** Holds the next answer of a route until `open()`; then the mock answers (or `answer`). */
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

/** Opens the screen on "Perfil do Sensei" (ready: its items may be changed by any examiner). */
async function openSensei(): Promise<UserEvent> {
  const { user } = await renderApp({ route: '/requisitos', signedInAs: 'examiner' });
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

function firstEditButton(): HTMLElement {
  const [edit] = screen.getAllByRole('button', { name: /^Editar / });
  if (!edit) throw new Error('sem o botão Editar');
  return edit;
}

describe('QA 4c: a recusa de "Renomear perfil" devolve o foco à janela (§ 6.7)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    server.use(
      ...createHandlers({ baseUrl: TEST_API_URL, db: createMockDb({ requirementProfiles: true }) }),
    );
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
  });

  it('rn017 503 no PUT: o foco volta ao nome, e o Tab seguinte fica na janela', async () => {
    const user = await openSensei();
    await user.click(screen.getByRole('button', { name: 'Renomear' }));
    const dialog = await screen.findByRole('dialog', { name: 'Renomear perfil' });
    const name = within(dialog).getByRole('textbox', { name: /Nome/ });
    await replaceText(user, name, 'Sensei 2');
    const request = hold('put', `${PROFILES_URL}/:id`, () =>
      HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Salvar' })).toBeDisabled();
    });
    request.open();
    await within(dialog).findByText(SYSTEM_BUSY);
    await waitFor(() => {
      expect(name).toHaveFocus();
    });
    await user.tab();
    expect(focusPlace(dialog)).toBe('na janela');
  });
});

describe('QA 4c: troca de layout com uma janela da tela aberta, saindo ou já fechada (§ 6.7)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    stubMatchMedia();
    server.use(
      ...createHandlers({ baseUrl: TEST_API_URL, db: createMockDb({ requirementProfiles: true }) }),
    );
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
    if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  });

  it('"Renomear perfil" a caminho, com um botão de linha lembrado: a tabela vira cartões e o foco não vai à linha atrás da janela; fechada, volta a "Renomear"', async () => {
    const user = await openSensei();
    // A row button had the focus before: the page remembers it for a change of layout.
    act(() => {
      firstEditButton().focus();
    });
    await user.click(screen.getByRole('button', { name: 'Renomear' }));
    const dialog = await screen.findByRole('dialog', { name: 'Renomear perfil' });
    await replaceText(user, within(dialog).getByRole('textbox', { name: /Nome/ }), 'Sensei 2');
    const request = hold('put', `${PROFILES_URL}/:id`);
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
      expect(screen.getByRole('button', { name: 'Renomear' })).toHaveFocus();
    });
  });

  it('"Excluir perfil" parada: os cartões viram tabela e o foco segue em "Cancelar"; Esc fecha e o foco volta a "Excluir"', async () => {
    const user = await openSensei();
    resizeTo(390);
    expect(await screen.findByRole('list', { name: 'Requisitos' })).toBeInTheDocument();
    act(() => {
      firstEditButton().focus();
    });
    await user.click(screen.getByRole('button', { name: 'Excluir' }));
    const dialog = await screen.findByRole('dialog', { name: 'Excluir perfil' });
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });

    resizeTo(1280);
    expect(await screen.findByRole('table', { name: 'Requisitos' })).toBeInTheDocument();
    expect(cancel).toHaveFocus();

    await user.keyboard('{Escape}');
    await dialogGone();
    expect(screen.getByRole('button', { name: 'Excluir' })).toHaveFocus();
  });

  it('"Editar requisito" parado, o foco num campo: a tabela vira cartões e o foco segue no campo; Esc volta ao botão do cartão; já sem janela, a volta à tabela leva o foco ao mesmo botão', async () => {
    const user = await openSensei();
    const edit = firstEditButton();
    const label = edit.getAttribute('aria-label') ?? edit.textContent;
    await user.click(edit);
    const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
    const category = within(dialog).getByRole('textbox', { name: /^Categoria/ });
    await user.click(category);
    expect(category).toHaveFocus();

    resizeTo(390);
    expect(await screen.findByRole('list', { name: 'Requisitos' })).toBeInTheDocument();
    expect(category).toHaveFocus();

    await user.keyboard('{Escape}');
    await dialogGone();
    expect(screen.getByRole('button', { name: label })).toHaveFocus();

    resizeTo(1280);
    expect(await screen.findByRole('table', { name: 'Requisitos' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: label })).toHaveFocus();
  });

  it('a troca de layout durante a saída de "Renomear perfil" (Esc) não leva o foco à linha lembrada; o fim da saída o leva a "Renomear"', async () => {
    const user = await openSensei();
    const edit = firstEditButton();
    const label = edit.getAttribute('aria-label') ?? edit.textContent;
    act(() => {
      edit.focus();
    });
    await user.click(screen.getByRole('button', { name: 'Renomear' }));
    await screen.findByRole('dialog', { name: 'Renomear perfil' });
    await user.keyboard('{Escape}');
    resizeTo(390);
    await dialogGone();
    expect(await screen.findByRole('list', { name: 'Requisitos' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Renomear' })).toHaveFocus();
    expect(screen.getByRole('button', { name: label })).not.toHaveFocus();
  });
});

describe('QA 4c: "Tentar de novo" dos perfis que termina com uma janela aberta (§ 6.7)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    server.use(
      ...createHandlers({ baseUrl: TEST_API_URL, db: createMockDb({ requirementProfiles: true }) }),
    );
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
  });

  it('os perfis chegam enquanto o "Novo requisito" do master está a caminho: o foco não vai ao seletor atrás da janela; fechada, vai à linha nova', async () => {
    let fail = true;
    server.use(
      http.get(PROFILES_URL, () =>
        fail ? HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }) : undefined,
      ),
    );
    const { user } = await renderApp({ route: '/requisitos', signedInAs: 'master' });
    await screen.findByRole('table', { name: 'Requisitos' });
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('Não foi possível carregar os perfis de requisitos');
    fail = false;
    const profiles = hold('get', PROFILES_URL);
    within(error).getByRole('button', { name: 'Tentar de novo' }).focus();
    await user.keyboard('{Enter}');

    await user.click(screen.getByRole('button', { name: 'Novo requisito' }));
    const dialog = await screen.findByRole('dialog', { name: 'Novo requisito' });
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
    const request = hold('post', REQUIREMENTS_URL);
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Salvar' })).toBeDisabled();
    });

    profiles.open();
    await screen.findByRole('button', { name: 'Novo perfil' });
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);
    expect(profileSelect()).not.toHaveFocus();

    request.open();
    await dialogGone();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Editar Golpe novo' })).toHaveFocus();
    });
  });
});
