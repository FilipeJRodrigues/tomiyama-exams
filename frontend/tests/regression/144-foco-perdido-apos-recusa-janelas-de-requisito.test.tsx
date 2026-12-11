/**
 * Erro: na tela de Requisitos, depois de uma recusa da API em "Novo requisito", "Editar requisito"
 * ou "Excluir requisito", o foco fica perdido na página. O botão de envio ("Salvar", "Excluir")
 * fica desabilitado enquanto o pedido vai (o `loading` do Mantine), o navegador tira o foco dele
 * e o põe no `body`, e a janela não o devolve quando a recusa chega: a janela continua aberta,
 * com a mensagem da API, e nenhum elemento dela tem o foco. Quem usa teclado ou leitor de tela
 * perde o lugar. O `FocusTrap` do Mantine não o traz de volta: o `scopeTab` (Mantine 9.7.4) só age
 * quando o foco já está dentro da janela, então o Tab seguinte segue a ordem da página. Em
 * "Editar requisito" o Tab vai ao botão "Abrir menu" do cabeçalho, atrás da janela aberta. As
 * outras janelas da mesma tela ("Novo perfil", "Renomear perfil", "Excluir perfil") já devolvem o
 * foco depois de uma recusa (ao campo ou a "Excluir perfil"/"Fechar"); `RequirementForm.tsx` e
 * `DeleteRequirementDialog.tsx` não. O erro já acontecia no main; o frontend o apontou na
 * correção ece136f da etapa 4c.
 * Esperado: depois da recusa, o foco está num elemento da janela (o campo da recusa, "Salvar" ou
 * "Excluir" para uma nova tentativa, ou outro da janela), nunca perdido na página; e o Tab seguinte
 * continua dentro da janela (§ 6.7: teclado; foco dentro do diálogo aberto).
 * Issue: #144 (QA da etapa 4c, reteste)
 */
import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createMockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { REQUIREMENTS_URL, openRequirements, replaceText } from '../features/requirements/helpers';
import { server, TEST_API_URL } from '../msw-server';

const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const HAS_ANSWERS = 'Requisito possui respostas registradas';
const LOCKED = 'Não é possível trocar a faixa ou o tipo de um requisito com respostas registradas';

/** Where the focus is: inside the open dialog, lost on the page, or on something behind it. */
function focusPlace(dialog: HTMLElement): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'perdido';
  if (dialog.contains(active)) return 'na janela';
  const name = active.getAttribute('aria-label') ?? active.textContent;
  return `atrás da janela: ${active.tagName} "${name.slice(0, 40)}"`;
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

/** Holds the next answer of a route until `open()`; then it answers `answer()`. */
function hold(
  method: 'post' | 'put' | 'delete',
  url: string,
  answer: () => Response,
): { open: () => void } {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  server.use(
    http[method](url, async () => {
      await gate;
      return answer();
    }),
  );
  return {
    open: () => {
      open();
    },
  };
}

/** Clicks the send button, waits while it is disabled, lets the refusal come and settle. */
async function refused(
  user: UserEvent,
  dialog: HTMLElement,
  send: HTMLElement,
  request: { open: () => void },
  message: string,
) {
  await user.click(send);
  await waitFor(() => {
    expect(send).toBeDisabled();
  });
  request.open();
  await within(dialog).findByText(message);
  await waitFor(() => {
    expect(send).toBeEnabled();
  });
}

/** After the refusal, and after one Tab. */
async function focusAfterRefusal(user: UserEvent, dialog: HTMLElement) {
  // The dialog's effects run after the refusal is on the screen.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const afterRefusal = focusPlace(dialog);
  await user.tab();
  const afterTab = focusPlace(dialog);
  return { afterRefusal, afterTab };
}

describe('rn017 o foco depois de uma recusa nas janelas de requisito (§ 6.5, § 6.7, #144)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db: createMockDb() }));
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
  });

  it('rn017 "Editar requisito" recusado (409 da faixa ou do tipo de um item com respostas): o foco fica na janela, também depois do Tab', async () => {
    const { user } = await openRequirements();
    await user.click(screen.getByRole('button', { name: 'Editar Osoto gari' }));
    const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
    const request = hold('put', `${REQUIREMENTS_URL}/:id`, () =>
      HttpResponse.json({ message: LOCKED }, { status: 409 }),
    );
    await refused(
      user,
      dialog,
      within(dialog).getByRole('button', { name: 'Salvar' }),
      request,
      LOCKED,
    );

    expect(await focusAfterRefusal(user, dialog)).toEqual({
      afterRefusal: 'na janela',
      afterTab: 'na janela',
    });
  });

  it('"Novo requisito" recusado (503): o foco fica na janela, também depois do Tab', async () => {
    const { user } = await openRequirements();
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
    const request = hold('post', REQUIREMENTS_URL, () =>
      HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
    );
    await refused(
      user,
      dialog,
      within(dialog).getByRole('button', { name: 'Salvar' }),
      request,
      SYSTEM_BUSY,
    );

    expect(await focusAfterRefusal(user, dialog)).toEqual({
      afterRefusal: 'na janela',
      afterTab: 'na janela',
    });
  });

  it('rn017 "Excluir requisito" recusado (409 do item com respostas): o foco fica na janela, também depois do Tab', async () => {
    const { user } = await openRequirements();
    await user.click(screen.getByRole('button', { name: 'Excluir Osoto gari' }));
    const dialog = await screen.findByRole('dialog', { name: 'Excluir requisito' });
    const request = hold('delete', `${REQUIREMENTS_URL}/:id`, () =>
      HttpResponse.json({ message: HAS_ANSWERS }, { status: 409 }),
    );
    await refused(
      user,
      dialog,
      within(dialog).getByRole('button', { name: 'Excluir' }),
      request,
      HAS_ANSWERS,
    );

    expect(await focusAfterRefusal(user, dialog)).toEqual({
      afterRefusal: 'na janela',
      afterTab: 'na janela',
    });
  });
});
