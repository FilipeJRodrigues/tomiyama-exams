/**
 * Erro: em "Novo evento" e "Editar evento" (§ 6.5), depois de uma recusa da API que não é do perfil
 * (409 "Outra alteração está em andamento. Tente de novo.", que a troca de perfil também recebe sob
 * concorrência, #212; 409 do encerramento com exames em andamento, #198; 503), o foco fica
 * perdido na página. "Salvar" fica desabilitado enquanto o pedido vai (o `loading` do Mantine), o
 * navegador tira o foco dele e o põe no `body`, e a janela não o devolve: ela continua aberta, com
 * a mensagem acima dos campos, e nenhum elemento dela tem o foco. Quem usa teclado ou leitor de
 * tela perde o lugar, e o `FocusTrap` do Mantine não o traz de volta (o `scopeTab` só age com o
 * foco já dentro da janela), então o Tab seguinte vai para trás da janela. A etapa 4d-2b passou a
 * devolver o foco só depois das recusas do perfil (`EventForm.tsx`: "Other refusals keep the focus
 * as before"); as outras ficaram como antes, sem foco. É o mesmo erro que
 * `144-foco-perdido-apos-recusa-janelas-de-requisito.test.tsx` apontou nas janelas de requisito.
 * Esperado: depois de qualquer recusa, o foco está num elemento da janela ("Salvar", para uma
 * nova tentativa, ou outro da janela), nunca perdido na página; e o Tab seguinte continua dentro
 * da janela (§ 6.7: teclado; foco dentro do diálogo aberto).
 * Issue: #144 (QA da etapa 4d-2)
 */
import { waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createMockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import {
  EVENTS_URL,
  field,
  openEdit,
  openEvents,
  openNew,
  replaceText,
  statusSelect,
} from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';

const TRY_AGAIN = 'Outra alteração está em andamento. Tente de novo.';
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const CLOSING_REFUSED =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.';
const CHILDREN_NAME = 'Exame infantil/2026';
const OPEN_NAME = 'Exame novembro/2026';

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
function hold(method: 'post' | 'put', url: string, answer: () => Response): { open: () => void } {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  server.use(
    http[method](
      url,
      async () => {
        await gate;
        return answer();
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

/** Clicks "Salvar", waits while it is disabled, lets the refusal come and settle. */
async function refused(
  user: UserEvent,
  dialog: HTMLElement,
  request: { open: () => void },
  message: string,
) {
  const send = within(dialog).getByRole('button', { name: 'Salvar' });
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
  // The form's effects run after the refusal is on the screen.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const afterRefusal = focusPlace(dialog);
  await user.tab();
  const afterTab = focusPlace(dialog);
  return { afterRefusal, afterTab };
}

describe('rn016 o foco depois das outras recusas da janela do evento (§ 6.5, § 6.7, #144)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    const db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    stopFixup = emulateFocusFixup();
  });

  afterEach(() => {
    stopFixup();
  });

  it('rn016 troca de perfil recusada com 409 "Outra alteração…" (#212): o foco fica na janela, também depois do Tab', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    const select = within(dialog).getByRole<HTMLSelectElement>('combobox', {
      name: /^Perfil de requisitos/,
    });
    await waitFor(() => {
      expect(Array.from(select.options).map((option) => option.textContent)).toContain('Principal');
    });
    await user.selectOptions(select, 'Principal');
    const request = hold('put', `${EVENTS_URL}/:id`, () =>
      HttpResponse.json({ message: TRY_AGAIN }, { status: 409 }),
    );
    await refused(user, dialog, request, TRY_AGAIN);

    expect(await focusAfterRefusal(user, dialog)).toEqual({
      afterRefusal: 'na janela',
      afterTab: 'na janela',
    });
  });

  it('rn016 rn008a encerrar pelo formulário com exame em andamento (409, #198): o foco fica na janela, também depois do Tab', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);
    await user.selectOptions(statusSelect(dialog), 'CLOSED');
    const request = hold('put', `${EVENTS_URL}/:id`, () =>
      HttpResponse.json({ message: CLOSING_REFUSED }, { status: 409 }),
    );
    await refused(user, dialog, request, CLOSING_REFUSED);

    expect(await focusAfterRefusal(user, dialog)).toEqual({
      afterRefusal: 'na janela',
      afterTab: 'na janela',
    });
  });

  it('"Novo evento" recusado (503): o foco fica na janela, também depois do Tab', async () => {
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await replaceText(user, field(dialog, /^Nome/), 'Exame dezembro/2026');
    await user.type(field(dialog, /^Data do exame/), '2026-12-05');
    const request = hold('post', EVENTS_URL, () =>
      HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
    );
    await refused(user, dialog, request, SYSTEM_BUSY);

    expect(await focusAfterRefusal(user, dialog)).toEqual({
      afterRefusal: 'na janela',
      afterTab: 'na janela',
    });
  });
});
