/**
 * Erro: na tela de Requisitos, com "Novo requisito", "Editar requisito", "Excluir requisito" ou
 * "Novo perfil" aberta e o pedido a caminho (o botão de envio fica desabilitado e o navegador tira
 * o foco dele, que cai na página), uma troca do perfil mostrado leva o foco para trás da janela,
 * que continua aberta: ao título "Requisitos" ou ao seletor de perfil. O efeito que trata a troca
 * do perfil mostrado (`RequirementsPage.tsx`, o `useEffect` de `shownProfile`) só se segura com
 * "Renomear perfil" ou "Excluir perfil" abertas (`holdsFocus`, etapa 4c); as outras janelas da
 * tela ficam de fora. Casos:
 *   - "Novo requisito": o `POST /requirements` recebe o 404 "Perfil de requisitos não encontrado"
 *     (outro examinador excluiu o perfil), o perfil sai da lista e a tela volta ao principal; o
 *     foco vai ao título atrás da janela, que mostra o erro.
 *   - "Editar requisito" e "Excluir requisito": o 409 "O perfil está sendo excluído. Os itens dele
 *     não podem mais ser alterados." recarrega os perfis; o perfil passa a "Excluindo…" (somente
 *     leitura) e o foco vai ao título atrás da janela.
 *   - "Novo perfil" (novo na etapa 4c): com o perfil mostrado em "Excluindo…" por esta sessão, a
 *     exclusão termina enquanto o novo perfil está a caminho; a tela volta ao principal com
 *     "Perfil “…” excluído." e o foco vai ao seletor atrás da janela, onde fica depois da recusa
 *     (503) que a janela mostra.
 * Os três primeiros casos (e o "Novo perfil" com o perfil excluído por outro examinador) já
 * aconteciam no main 68311e0 (etapas 4a e 4b), conferido rodando este cenário no código do main;
 * a etapa 4c trouxe o caminho do fim da exclusão desta sessão.
 * Esperado: enquanto uma janela está aberta, a troca do perfil mostrado não põe o foco atrás dela
 * (§ 6.7: o foco só se move quando está perdido, e nunca para fora de um diálogo aberto); a janela
 * devolve o foco quando fecha, como "Renomear perfil" e "Excluir perfil" já fazem.
 * Issue: #144 (etapa 4c; o erro vem das etapas 4a e 4b)
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MOCK_PROFILE_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { REQUIREMENTS_URL, replaceText } from '../features/requirements/helpers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;
const ITEMS_DELETING = 'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.';

let db: MockDb;

function profileSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'Perfil de requisitos' });
}

function profileState(): HTMLElement {
  const box = document.querySelector<HTMLElement>('[data-profile-state]');
  if (!box) throw new Error('sem o estado do perfil');
  return box;
}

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

/** Holds the next answer of a route until `open()`; the mock answers then (or `answer`). */
function hold(
  method: 'post' | 'put' | 'delete',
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

/** Where the focus is: inside the open dialog, lost on the page, or on something behind it. */
function focusPlace(dialog: HTMLElement): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'perdido';
  if (dialog.contains(active)) return 'na janela';
  return `atrás da janela: ${active.tagName} "${active.textContent.slice(0, 40)}"`;
}

describe('o foco não vai para trás de uma janela aberta quando o perfil mostrado muda (#144)', () => {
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

  it('rn017 "Novo requisito": o 404 do perfil leva a tela ao principal, e o foco não vai ao título atrás da janela', async () => {
    const user = await openSensei();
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
    // Another examiner deleted the profile: the POST answers 404.
    db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== SENSEI);
    const request = hold('post', REQUIREMENTS_URL);
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Salvar' })).toBeDisabled();
    });
    request.open();
    await within(dialog).findByText('Perfil de requisitos não encontrado');
    await waitFor(() => {
      expect(profileSelect()).toHaveValue('main');
    });
    expect(screen.getByRole('dialog', { name: 'Novo requisito' })).toBeInTheDocument();
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);
  });

  it('rn017 "Editar requisito": o 409 do perfil em exclusão recarrega os perfis ("Excluindo…"), e o foco não vai ao título atrás da janela', async () => {
    const user = await openSensei();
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
    expect(screen.getByRole('dialog', { name: 'Editar requisito' })).toBeInTheDocument();
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);
  });

  it('rn017 "Excluir requisito": o 409 do perfil em exclusão recarrega os perfis ("Excluindo…"), e o foco não vai ao título atrás da janela', async () => {
    const user = await openSensei();
    const [remove] = screen.getAllByRole('button', { name: /^Excluir .+/ });
    if (!remove) throw new Error('sem o botão Excluir do item');
    await user.click(remove);
    const dialog = await screen.findByRole('dialog');
    senseiDeletedByAnother();
    const request = hold('delete', `${REQUIREMENTS_URL}/:id`);
    const confirm = within(dialog)
      .getAllByRole('button')
      .find((button) => /^Excluir/.test(button.textContent));
    if (!confirm) throw new Error('sem o botão que confirma');
    await user.click(confirm);
    await waitFor(() => {
      expect(confirm).toBeDisabled();
    });
    request.open();
    await within(dialog).findByText(ITEMS_DELETING);
    await waitFor(() => {
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
    });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);
  });

  it('rn017 "Novo perfil": a exclusão pedida por esta sessão termina com o novo perfil a caminho; o foco não vai ao seletor atrás da janela, nem depois da recusa', async () => {
    // 2 profiles: "Novo perfil" stays offered while "Perfil do Sensei" is being deleted.
    db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== SUMMER);
    db.requirements = db.requirements.filter((item) => item.profile_id !== SUMMER);
    const user = await openSensei();
    await user.click(screen.getByRole('button', { name: 'Excluir' }));
    const confirm = await screen.findByRole('dialog', { name: 'Excluir perfil' });
    await user.click(within(confirm).getByRole('button', { name: 'Excluir perfil' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    await within(profileState()).findByText('Excluindo…');

    await user.click(screen.getByRole('button', { name: 'Novo perfil' }));
    const dialog = await screen.findByRole('dialog', { name: 'Novo perfil' });
    await replaceText(user, within(dialog).getByRole('textbox', { name: /Nome/ }), 'Inverno');
    const request = hold('post', PROFILES_URL, () =>
      HttpResponse.json(
        { message: 'Sistema ocupado no momento. Tente de novo em instantes.' },
        { status: 503 },
      ),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Criar perfil' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Criar perfil' })).toBeDisabled();
    });
    // The deletion ends on the server; the list read when the window gets the focus back sees it.
    db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== SENSEI);
    windowRefocus();
    await screen.findByText('Perfil “Perfil do Sensei” excluído.');
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);

    request.open();
    await within(dialog).findByText('Sistema ocupado no momento. Tente de novo em instantes.');
    expect(screen.getByRole('dialog', { name: 'Novo perfil' })).toBeInTheDocument();
    expect(focusPlace(dialog)).not.toMatch(/^atrás/);
  });
});
