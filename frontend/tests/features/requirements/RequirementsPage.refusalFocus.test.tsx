/**
 * Requirements screen (§ 6.5, § 6.7, #144 step 4c): where the focus goes after a refusal of the
 * API in "Novo requisito", "Editar requisito" and "Excluir requisito". The send button is
 * disabled while the request goes (Mantine's `loading`), a browser takes the focus away from it,
 * and the dialog's focus trap does not bring it back; so the dialog does, when the refusal comes:
 * to the field the refusal is about (a 400 about a field, the RN017 409 of the belt or the kind
 * changed on an item with answers), or else back to "Salvar" or "Excluir", for a new try. These
 * dialogs keep every field and the send button after any refusal (none of them leaves only
 * "Fechar"), so a refusal no new try would change (the item gone, an item with answers) also
 * goes back to the send button. A focus the user has elsewhere in the dialog stays. The Tab that
 * follows stays in the dialog.
 */
import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import {
  REQUIREMENTS_URL,
  beltFilter,
  openRequirements,
  replaceText,
  rowDescriptions,
} from './helpers';

const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const FULL_BELT = 'Ordem: a faixa já tem um item na ordem 9999; informe a ordem do novo item';
const LOCKED = 'Não é possível trocar a faixa ou o tipo de um requisito com respostas registradas';
const NOT_FOUND = 'Requisito não encontrado';
const HAS_ANSWERS = 'Requisito possui respostas registradas';

let db: MockDb;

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

/**
 * Holds the next answer of a route until `open()`; then it answers `answer()`, or the mock
 * answers. Only the first request is held: a new try goes to the mock.
 */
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

/**
 * Sends with `send` (a click on the button, or Enter in a field), lets the refusal come and waits
 * for the send button to come back. Returns where the focus was while the request was on its way.
 */
async function refusedAfter(
  dialog: HTMLElement,
  button: HTMLElement,
  request: { open: () => void },
  message: string,
  send: () => Promise<void>,
): Promise<Element | null> {
  await send();
  await waitFor(() => {
    expect(button).toBeDisabled();
  });
  const whileSending = document.activeElement;
  request.open();
  await within(dialog).findByText(message);
  await waitFor(() => {
    expect(button).toBeEnabled();
  });
  return whileSending;
}

function saveButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

function confirmButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Excluir' });
}

/** The Tab after the refusal stays in the dialog. */
async function tabStaysIn(user: UserEvent, dialog: HTMLElement) {
  await user.tab();
  expect(dialog).toContainElement(document.activeElement as HTMLElement | null);
}

async function dialogGone() {
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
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

describe('requirements screen: the focus after a refusal of the API, in the item dialogs (§ 6.5, § 6.7, #144)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    db = createMockDb();
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
  });

  describe('"Novo requisito" and "Editar requisito"', () => {
    it('a refusal about a field (400 of the full belt): the focus goes to the field, "Ordem"; the Tab stays in the dialog', async () => {
      const { user } = await openRequirements();
      const dialog = await openNew(user);
      const request = holdOnce('post', REQUIREMENTS_URL, () =>
        HttpResponse.json({ message: FULL_BELT }, { status: 400 }),
      );
      const save = saveButton(dialog);
      // Disabled while it goes: the browser took the focus to the page.
      expect(await refusedAfter(dialog, save, request, FULL_BELT, () => user.click(save))).toBe(
        document.body,
      );

      await waitFor(() => {
        expect(within(dialog).getByRole('textbox', { name: /^Ordem/ })).toHaveFocus();
      });
      await tabStaysIn(user, dialog);
    });

    it('rn017 the 409 of an item with answers: the focus goes to the kind changed, then to the belt changed', async () => {
      const { user } = await openRequirements();
      await user.selectOptions(beltFilter(), 'Roxa');
      await screen.findByRole('button', { name: 'Editar Ogoshi' });
      const dialog = await openEdit(user, 'Ogoshi');
      const kind = within(dialog).getByRole('combobox', { name: /^Tipo/ });
      const belt = within(dialog).getByRole('combobox', { name: /^Faixa/ });
      const save = saveButton(dialog);

      await user.selectOptions(kind, 'Teórico');
      let request = holdOnce('put', `${REQUIREMENTS_URL}/:id`);
      // Disabled while it goes: the browser took the focus to the page.
      expect(await refusedAfter(dialog, save, request, LOCKED, () => user.click(save))).toBe(
        document.body,
      );
      await waitFor(() => {
        expect(kind).toHaveFocus();
      });

      // The kind back as it was, the belt changed: the refusal is about the belt now.
      await user.selectOptions(kind, 'Prático');
      await user.selectOptions(belt, 'Marrom');
      request = holdOnce('put', `${REQUIREMENTS_URL}/:id`);
      // Disabled while it goes: the browser took the focus to the page.
      expect(await refusedAfter(dialog, save, request, LOCKED, () => user.click(save))).toBe(
        document.body,
      );
      await waitFor(() => {
        expect(belt).toHaveFocus();
      });
      await tabStaysIn(user, dialog);
    });

    it('a refusal that may go again (503): the focus goes back to "Salvar"; Enter sends again and saves', async () => {
      const { user } = await openRequirements();
      const dialog = await openEdit(user, 'Deashi barai');
      await replaceText(
        user,
        within(dialog).getByRole('textbox', { name: /^Descrição/ }),
        'Deashi harai',
      );
      const request = holdOnce('put', `${REQUIREMENTS_URL}/:id`, () =>
        HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
      );
      const save = saveButton(dialog);
      // Disabled while it goes: the browser took the focus to the page.
      expect(await refusedAfter(dialog, save, request, SYSTEM_BUSY, () => user.click(save))).toBe(
        document.body,
      );

      await waitFor(() => {
        expect(save).toHaveFocus();
      });
      await user.keyboard('{Enter}');
      await dialogGone();
      expect(rowDescriptions()).toContain('Deashi harai');
    });

    it('a refusal no new try would change (the item gone, 404): the dialog keeps "Salvar", and the focus goes back to it; the Tab stays in the dialog', async () => {
      const { user } = await openRequirements();
      const dialog = await openEdit(user, 'Deashi barai');
      db.requirements = db.requirements.filter((item) => item.description !== 'Deashi barai');
      const request = holdOnce('put', `${REQUIREMENTS_URL}/:id`);
      const save = saveButton(dialog);
      // Disabled while it goes: the browser took the focus to the page.
      expect(await refusedAfter(dialog, save, request, NOT_FOUND, () => user.click(save))).toBe(
        document.body,
      );

      await waitFor(() => {
        expect(save).toHaveFocus();
      });
      // The list caught up behind the dialog, without taking the focus out of it.
      await waitFor(() => {
        expect(rowDescriptions()).not.toContain('Deashi barai');
      });
      expect(save).toHaveFocus();
      await tabStaysIn(user, dialog);
    });

    it('sent with Enter from a field (the focus never left it): after the refusal it stays there', async () => {
      const { user } = await openRequirements();
      const dialog = await openNew(user);
      const category = within(dialog).getByRole('textbox', { name: /^Categoria/ });
      const request = holdOnce('post', REQUIREMENTS_URL, () =>
        HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
      );
      const whileSending = await refusedAfter(
        dialog,
        saveButton(dialog),
        request,
        SYSTEM_BUSY,
        async () => {
          await user.click(category);
          await user.keyboard('{Enter}');
        },
      );
      expect(whileSending).toBe(category);

      // Wait for the dialog's effects: the focus the user has stays where it is.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(category).toHaveFocus();
    });
  });

  describe('"Excluir requisito"', () => {
    it('a refusal that may go again (503): the focus goes back to "Excluir"; Enter deletes', async () => {
      const { user } = await openRequirements();
      const dialog = await openDelete(user, 'Deashi barai');
      const request = holdOnce('delete', `${REQUIREMENTS_URL}/:id`, () =>
        HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
      );
      const confirm = confirmButton(dialog);
      // Disabled while it goes: the browser took the focus to the page.
      expect(
        await refusedAfter(dialog, confirm, request, SYSTEM_BUSY, () => user.click(confirm)),
      ).toBe(document.body);

      await waitFor(() => {
        expect(confirm).toHaveFocus();
      });
      await user.keyboard('{Enter}');
      await dialogGone();
      expect(rowDescriptions()).not.toContain('Deashi barai');
    });

    it('rn017 a refusal no new try would change (an item with answers, 409): the dialog keeps "Excluir", and the focus goes back to it; the Tab stays in the dialog', async () => {
      const { user } = await openRequirements();
      await user.selectOptions(beltFilter(), 'Roxa');
      await screen.findByRole('button', { name: 'Excluir Professor' });
      const dialog = await openDelete(user, 'Professor');
      const request = holdOnce('delete', `${REQUIREMENTS_URL}/:id`);
      const confirm = confirmButton(dialog);
      // Disabled while it goes: the browser took the focus to the page.
      expect(
        await refusedAfter(dialog, confirm, request, HAS_ANSWERS, () => user.click(confirm)),
      ).toBe(document.body);

      await waitFor(() => {
        expect(confirm).toHaveFocus();
      });
      await tabStaysIn(user, dialog);
      expect(rowDescriptions()).toContain('Professor');
    });
  });
});
