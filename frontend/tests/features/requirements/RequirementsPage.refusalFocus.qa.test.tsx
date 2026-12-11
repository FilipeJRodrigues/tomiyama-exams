/**
 * QA da etapa 4c do #144, terceiro reteste (correção 5e38c17; § 6.5, § 6.7): o foco depois de uma
 * recusa da API em "Novo requisito", "Editar requisito" e "Excluir requisito" nos casos que os
 * testes do frontend não cobrem: a recusa repetida (o foco volta toda vez), o foco que a pessoa pôs
 * em outro campo durante o envio (fica lá), a janela aberta de novo depois de uma recusa (sem o erro
 * antigo e com o foco no lugar de sempre), "Editar requisito" num perfil que passou a ser excluído
 * com a janela aberta (409 do perfil em exclusão) e o layout de 390 px (janela em tela cheia).
 */
import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createMockDb, MOCK_PROFILE_IDS, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import { REQUIREMENTS_URL, beltFilter, openRequirements, replaceText } from './helpers';

const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const FULL_BELT = 'Ordem: a faixa já tem um item na ordem 9999; informe a ordem do novo item';
const CATEGORY_TOO_LONG = 'Categoria: máximo de 40 caracteres';
const ITEMS_DELETING = 'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.';
const LOCKED = 'Não é possível trocar a faixa ou o tipo de um requisito com respostas registradas';

let db: MockDb;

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

/** Holds the next request of a route until `open()`; then `answer()`, or the mock. Only once. */
function holdOnce(
  method: 'post' | 'put' | 'delete',
  url: string,
  answer?: () => Response,
): { open: () => void } {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  server.use(
    http[method](
      url,
      async () => {
        await gate;
        return answer ? answer() : undefined;
      },
      { once: true },
    ),
  );
  return {
    open: () => {
      open();
    },
  };
}

function busy(): Response {
  return HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 });
}

/** Sends with `send`, waits while `button` is disabled, lets the answer come and settle. */
async function refusedAfter(
  dialog: HTMLElement,
  button: HTMLElement,
  request: { open: () => void },
  message: string,
  send: () => Promise<void>,
  whileSending?: () => Promise<void>,
) {
  await send();
  await waitFor(() => {
    expect(button).toBeDisabled();
  });
  if (whileSending) await whileSending();
  request.open();
  await within(dialog).findByText(message);
  await waitFor(() => {
    expect(button).toBeEnabled();
  });
  // The dialog's effects run after the refusal is on the screen.
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function tabStaysIn(user: UserEvent, dialog: HTMLElement) {
  await user.tab();
  expect(dialog).toContainElement(document.activeElement as HTMLElement | null);
}

async function dialogGone() {
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
}

function saveButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

function confirmButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Excluir' });
}

async function openNew(user: UserEvent): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: 'Novo requisito' }));
  const dialog = await screen.findByRole('dialog', { name: 'Novo requisito' });
  await user.selectOptions(within(dialog).getByRole('combobox', { name: /^Tipo/ }), 'Teórico');
  await replaceText(
    user,
    within(dialog).getByRole('textbox', { name: /^Categoria/ }),
    'Vocabulário',
  );
  await replaceText(user, within(dialog).getByRole('textbox', { name: /^Descrição/ }), 'Começar');
  return dialog;
}

async function openEdit(user: UserEvent, description: string): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: `Editar ${description}` }));
  return screen.findByRole('dialog', { name: 'Editar requisito' });
}

async function openDelete(user: UserEvent, description: string): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: `Excluir ${description}` }));
  return screen.findByRole('dialog', { name: 'Excluir requisito' });
}

describe('QA 4c (reteste 3): o foco depois de uma recusa nas janelas de requisito (§ 6.5, § 6.7, #144)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
  });

  it('a recusa repetida em "Excluir requisito" (503 duas vezes, a segunda com Enter): o foco volta a "Excluir" nas duas e o Tab fica na janela', async () => {
    const { user } = await openRequirements();
    const dialog = await openDelete(user, 'Deashi barai');
    const confirm = confirmButton(dialog);

    let request = holdOnce('delete', `${REQUIREMENTS_URL}/:id`, busy);
    await refusedAfter(dialog, confirm, request, SYSTEM_BUSY, () => user.click(confirm));
    expect(confirm).toHaveFocus();

    request = holdOnce('delete', `${REQUIREMENTS_URL}/:id`, busy);
    await refusedAfter(dialog, confirm, request, SYSTEM_BUSY, () => user.keyboard('{Enter}'));
    expect(confirm).toHaveFocus();
    expect(within(dialog).getAllByRole('alert')).toHaveLength(1);
    await tabStaysIn(user, dialog);
  });

  it('a recusa repetida de um campo ("Novo requisito", 400 da faixa cheia duas vezes): o foco volta a "Ordem" nas duas', async () => {
    const { user } = await openRequirements();
    const dialog = await openNew(user);
    const save = saveButton(dialog);
    const order = within(dialog).getByRole('textbox', { name: /^Ordem/ });
    const full = () => HttpResponse.json({ message: FULL_BELT }, { status: 400 });

    let request = holdOnce('post', REQUIREMENTS_URL, full);
    await refusedAfter(dialog, save, request, FULL_BELT, () => user.click(save));
    expect(order).toHaveFocus();

    // A new try without filling the order: the same refusal, the focus on "Ordem" again.
    request = holdOnce('post', REQUIREMENTS_URL, full);
    await refusedAfter(dialog, save, request, FULL_BELT, () => user.click(save));
    expect(order).toHaveFocus();
    await tabStaysIn(user, dialog);
  });

  it('o foco que a pessoa pôs em "Descrição" durante o envio fica lá (503, e um 400 sobre "Categoria")', async () => {
    const { user } = await openRequirements();
    const dialog = await openEdit(user, 'Deashi barai');
    const save = saveButton(dialog);
    const description = within(dialog).getByRole('textbox', { name: /^Descrição/ });

    let request = holdOnce('put', `${REQUIREMENTS_URL}/:id`, busy);
    await refusedAfter(
      dialog,
      save,
      request,
      SYSTEM_BUSY,
      () => user.click(save),
      async () => {
        expect(document.activeElement).toBe(document.body);
        await user.click(description);
      },
    );
    expect(description).toHaveFocus();

    // A refusal about another field: the focus the user put somewhere stays there too.
    request = holdOnce('put', `${REQUIREMENTS_URL}/:id`, () =>
      HttpResponse.json({ message: CATEGORY_TOO_LONG }, { status: 400 }),
    );
    await refusedAfter(
      dialog,
      save,
      request,
      CATEGORY_TOO_LONG,
      () => user.click(save),
      () => user.click(description),
    );
    expect(description).toHaveFocus();
  });

  it('a janela aberta de novo depois de uma recusa vem sem o erro antigo e com o foco no lugar de sempre ("Editar", "Excluir", e "Novo" seguido de "Editar")', async () => {
    const { user } = await openRequirements();

    // "Editar requisito": 503, "Cancelar", aberta de novo.
    let dialog = await openEdit(user, 'Deashi barai');
    let request = holdOnce('put', `${REQUIREMENTS_URL}/:id`, busy);
    await refusedAfter(dialog, saveButton(dialog), request, SYSTEM_BUSY, () =>
      user.click(saveButton(dialog)),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    dialog = await openEdit(user, 'Deashi barai');
    const belt = within(dialog).getByRole('combobox', { name: /^Faixa/ });
    await waitFor(() => {
      expect(belt).toHaveFocus();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(belt).toHaveFocus();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).queryByText(SYSTEM_BUSY)).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();

    // "Excluir requisito": 503, "Cancelar", aberta de novo.
    dialog = await openDelete(user, 'Deashi barai');
    request = holdOnce('delete', `${REQUIREMENTS_URL}/:id`, busy);
    await refusedAfter(dialog, confirmButton(dialog), request, SYSTEM_BUSY, () =>
      user.click(confirmButton(dialog)),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    dialog = await openDelete(user, 'Deashi barai');
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cancel).toHaveFocus();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    await user.click(cancel);
    await dialogGone();

    // "Novo requisito" refused (400 of the full belt), then "Editar requisito".
    dialog = await openNew(user);
    request = holdOnce('post', REQUIREMENTS_URL, () =>
      HttpResponse.json({ message: FULL_BELT }, { status: 400 }),
    );
    await refusedAfter(dialog, saveButton(dialog), request, FULL_BELT, () =>
      user.click(saveButton(dialog)),
    );
    await user.keyboard('{Escape}');
    await dialogGone();
    dialog = await openEdit(user, 'Deashi barai');
    const editBelt = within(dialog).getByRole('combobox', { name: /^Faixa/ });
    await waitFor(() => {
      expect(editBelt).toHaveFocus();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(editBelt).toHaveFocus();
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('"Editar requisito" num perfil que passou a ser excluído com a janela aberta (409): a janela segue com "Salvar", o foco volta a ele e o Tab fica na janela; fechada, o foco não se perde', async () => {
    const { user } = await renderApp({ route: '/requisitos', signedInAs: 'examiner' });
    await screen.findByRole('table', { name: 'Requisitos' });
    const select = await screen.findByRole('combobox', { name: 'Perfil de requisitos' });
    await waitFor(() => {
      expect(Array.from((select as HTMLSelectElement).options).map((o) => o.textContent)).toContain(
        'Perfil do Sensei',
      );
    });
    await user.selectOptions(select, 'Perfil do Sensei');
    await screen.findByRole('button', { name: 'Novo requisito' });
    const dialog = await openEdit(user, 'Deashi barai');

    // Another examiner deletes the profile meanwhile.
    db.requirementProfiles = db.requirementProfiles.map((profile) =>
      profile.id === MOCK_PROFILE_IDS.ready
        ? {
            ...profile,
            status: 'DELETING',
            delete_updated_at: new Date().toISOString(),
            delete_stalled: false,
          }
        : profile,
    );
    const save = saveButton(dialog);
    const request = holdOnce('put', `${REQUIREMENTS_URL}/:id`);
    await refusedAfter(dialog, save, request, ITEMS_DELETING, () => user.click(save));
    expect(save).toHaveFocus();
    expect(save).toBeEnabled();
    await tabStaysIn(user, dialog);

    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  it('rn017 o 409 do tipo trocado num item com respostas, enviado com Enter em "Categoria": o foco fica em "Categoria", não vai ao "Tipo"', async () => {
    const { user } = await openRequirements();
    await user.selectOptions(beltFilter(), 'Roxa');
    await screen.findByRole('button', { name: 'Editar Ogoshi' });
    const dialog = await openEdit(user, 'Ogoshi');
    const kind = within(dialog).getByRole('combobox', { name: /^Tipo/ });
    const category = within(dialog).getByRole('textbox', { name: /^Categoria/ });
    await user.selectOptions(kind, 'Teórico');

    const request = holdOnce('put', `${REQUIREMENTS_URL}/:id`);
    await refusedAfter(dialog, saveButton(dialog), request, LOCKED, async () => {
      await user.click(category);
      await user.keyboard('{Enter}');
    });
    expect(category).toHaveFocus();
    expect(kind).not.toHaveFocus();
  });

  describe('a 390 px (janela em tela cheia)', () => {
    async function openPhone() {
      setViewportWidth(390);
      const result = await renderApp({ route: '/requisitos', signedInAs: 'master' });
      await screen.findByRole('list', { name: 'Requisitos' });
      return result;
    }

    it('"Editar requisito" recusado (503): o foco volta a "Salvar" e o Tab fica na janela', async () => {
      const { user } = await openPhone();
      const dialog = await openEdit(user, 'Deashi barai');
      const save = saveButton(dialog);
      const request = holdOnce('put', `${REQUIREMENTS_URL}/:id`, busy);
      await refusedAfter(dialog, save, request, SYSTEM_BUSY, () => user.click(save));
      expect(save).toHaveFocus();
      await tabStaysIn(user, dialog);
    });

    it('"Novo requisito" recusado sobre a ordem (400): o foco vai a "Ordem"', async () => {
      const { user } = await openPhone();
      const dialog = await openNew(user);
      const save = saveButton(dialog);
      const request = holdOnce('post', REQUIREMENTS_URL, () =>
        HttpResponse.json({ message: FULL_BELT }, { status: 400 }),
      );
      await refusedAfter(dialog, save, request, FULL_BELT, () => user.click(save));
      expect(within(dialog).getByRole('textbox', { name: /^Ordem/ })).toHaveFocus();
      await tabStaysIn(user, dialog);
    });

    it('"Excluir requisito" recusado (503): o foco volta a "Excluir"', async () => {
      const { user } = await openPhone();
      const dialog = await openDelete(user, 'Deashi barai');
      const confirm = confirmButton(dialog);
      const request = holdOnce('delete', `${REQUIREMENTS_URL}/:id`, busy);
      await refusedAfter(dialog, confirm, request, SYSTEM_BUSY, () => user.click(confirm));
      expect(confirm).toHaveFocus();
      await tabStaysIn(user, dialog);
    });
  });
});
