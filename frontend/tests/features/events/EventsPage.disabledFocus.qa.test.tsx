/**
 * Cobertura do qa-frontend no reteste 2 da etapa 4d-2 do #144 (§ 6.5, § 6.7, RN016): a correção
 * que conta como perdido o foco num controle que a recusa desabilitou (`disabledFocusIn` no
 * `EventForm`, o perfil depois do 409 da trava). Um foco num controle que funciona não é puxado: a
 * data só leitura (`readOnly`) de "Editar evento", o "Tentar de novo" dos perfis (que continua
 * funcionando depois), "Cancelar" (desabilitado só enquanto o pedido ia) e um botão fora da janela.
 * Um foco fora do formulário mas dentro da janela continua como antes da correção: o conteúdo da
 * janela (onde cai um clique no título) e o X "Fechar" (desabilitado enquanto o pedido ia). E o
 * efeito roda uma vez por recusa: "Salvar" recebe o foco uma vez, e depois releituras e digitação
 * não o puxam.
 *
 * Cada caso roda num navegador com e sem a regra de "focus fixup" do HTML (jsdom não a aplica).
 * A resposta fica presa (`holdOnce`) enquanto o pedido vai, nunca com espera de tempo.
 */
import { act, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { MSG_EVENT_PROFILE_LOCKED } from '../../../src/api/queries';
import { createMockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { EVENTS_URL, field, gate, openEdit, openEvents, statusSelect } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const CHILDREN_NAME = 'Exame infantil/2026';
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const NAME_TOO_LONG = 'Nome: máximo de 80 caracteres';

const BROWSERS = ['com o focus fixup', 'sem o focus fixup'] as const;
type Browser = (typeof BROWSERS)[number];

/**
 * The HTML "focus fixup" rule, which jsdom does not apply: a focused control that becomes
 * disabled loses the focus to the body.
 */
function emulateFocusFixup(): () => void {
  const observer = new MutationObserver(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !active.hasAttribute('disabled')) return;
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

/** Holds the next `PUT /events/{id}` until `open()`; then it answers `reply()`. Only once. */
function holdPut(reply: () => Response): { open: () => void } {
  const held = gate();
  server.use(
    http.put(
      `${EVENTS_URL}/:id`,
      async () => {
        await held.wait;
        return reply();
      },
      { once: true },
    ),
  );
  return { open: held.release };
}

function answer(status: number, message: string): () => Response {
  return () => HttpResponse.json({ message }, { status });
}

function saveButton(dialog: HTMLElement): HTMLButtonElement {
  return within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Salvar' });
}

function profileSelect(dialog: HTMLElement): HTMLSelectElement {
  return within(dialog).getByRole<HTMLSelectElement>('combobox', {
    name: /^Perfil de requisitos/,
  });
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

/** The children's event, with the profiles loaded and "Principal" chosen (a change of profile). */
async function changeProfile(user: UserEvent, dialog: HTMLElement): Promise<string> {
  await waitFor(() => {
    expect(Array.from(profileSelect(dialog).options).map((o) => o.textContent)).toContain(
      'Principal',
    );
  });
  const loaded = profileSelect(dialog).value;
  await user.selectOptions(profileSelect(dialog), 'Principal');
  return loaded;
}

/**
 * Sends with `send` (a click on "Salvar" by default), waits while "Salvar" is disabled, runs
 * `whileSending`, lets the refusal come and waits for its `message`, for "Salvar" to be back and
 * for the form's effects.
 */
async function refused(
  user: UserEvent,
  dialog: HTMLElement,
  request: { open: () => void },
  message: string,
  {
    send = () => user.click(saveButton(dialog)),
    whileSending,
  }: { send?: () => Promise<void>; whileSending?: () => Promise<void> | void } = {},
) {
  await send();
  await waitFor(() => {
    expect(saveButton(dialog)).toBeDisabled();
  });
  if (whileSending) await whileSending();
  request.open();
  await within(dialog).findByText(message);
  await waitFor(() => {
    expect(saveButton(dialog)).toBeEnabled();
  });
  await settle();
}

/** "Salvar" pressed without moving the focus (a mouse click in Safari, which keeps it). */
function sendKeepingFocus(dialog: HTMLElement): () => Promise<void> {
  return async () => {
    await act(async () => {
      saveButton(dialog).click();
      await Promise.resolve();
    });
  };
}

let stopFixup: () => void = () => undefined;

beforeEach(() => {
  const db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
});

afterEach(() => {
  stopFixup();
  stopFixup = () => undefined;
  document.querySelectorAll('[data-qa-outside]').forEach((element) => {
    element.remove();
  });
  vi.restoreAllMocks();
});

function useBrowser(browser: Browser) {
  if (browser === 'com o focus fixup') stopFixup = emulateFocusFixup();
}

describe.each(BROWSERS)(
  'qa: depois da recusa, um foco num controle que funciona não é puxado (navegador %s; § 6.7, #144)',
  (browser) => {
    beforeEach(() => {
      useBrowser(browser);
    });

    it('rn016 409 da trava com o foco na data só leitura (readOnly): o foco fica na data', async () => {
      const { user } = await openEvents();
      const dialog = await openEdit(user, CHILDREN_NAME);
      const loaded = await changeProfile(user, dialog);
      const date = field(dialog, /^Data do exame/);
      expect(date).toHaveAttribute('readonly');
      expect(date).toBeEnabled();

      await refused(
        user,
        dialog,
        holdPut(answer(409, MSG_EVENT_PROFILE_LOCKED)),
        MSG_EVENT_PROFILE_LOCKED,
        { whileSending: () => user.click(date) },
      );
      expect(profileSelect(dialog)).toBeDisabled();
      expect(profileSelect(dialog)).toHaveValue(loaded);
      expect(date).toHaveFocus();
    });

    it.each([
      ['503', 503, SYSTEM_BUSY],
      ['400 do nome (o campo da recusa)', 400, NAME_TOO_LONG],
    ] as const)(
      'perfis com falha e %s com o foco em "Tentar de novo": o foco fica lá, e o botão ainda carrega os perfis',
      async (_label, status, message) => {
        server.use(
          http.get(
            PROFILES_URL,
            () => HttpResponse.json({ message: 'Sistema ocupado no momento.' }, { status: 503 }),
            { once: true },
          ),
        );
        const { user } = await openEvents();
        const dialog = await openEdit(user, CHILDREN_NAME);
        const retry = await within(dialog).findByRole('button', { name: 'Tentar de novo' });

        await refused(user, dialog, holdPut(answer(status, message)), message, {
          whileSending: () => {
            act(() => {
              retry.focus();
            });
          },
        });
        expect(retry).toHaveFocus();

        await user.keyboard('{Enter}');
        await waitFor(() => {
          expect(
            within(dialog).queryByRole('button', { name: 'Tentar de novo' }),
          ).not.toBeInTheDocument();
        });
        await waitFor(() => {
          expect(profileSelect(dialog)).toHaveFocus();
        });
        expect(profileSelect(dialog)).toBeEnabled();
      },
    );

    it('rn016 409 da trava com o foco num botão fora da janela (um aviso por cima dela): fica lá', async () => {
      const { user } = await openEvents();
      const dialog = await openEdit(user, CHILDREN_NAME);
      await changeProfile(user, dialog);
      const outside = document.createElement('button');
      outside.textContent = 'Fechar aviso';
      outside.setAttribute('data-qa-outside', '');
      document.body.append(outside);

      await refused(
        user,
        dialog,
        holdPut(answer(409, MSG_EVENT_PROFILE_LOCKED)),
        MSG_EVENT_PROFILE_LOCKED,
        {
          whileSending: () => {
            act(() => {
              outside.focus();
            });
          },
        },
      );
      expect(profileSelect(dialog)).toBeDisabled();
      expect(outside).toHaveFocus();
    });

    it('503 com o foco em "Cancelar", desabilitado só enquanto o pedido ia: o foco fica em "Cancelar" (ou vai a "Salvar" se o navegador o tirou)', async () => {
      const { user } = await openEvents();
      const dialog = await openEdit(user, CHILDREN_NAME);
      const cancel = within(dialog).getByRole('button', { name: 'Cancelar' });
      act(() => {
        cancel.focus();
      });

      await refused(user, dialog, holdPut(answer(503, SYSTEM_BUSY)), SYSTEM_BUSY, {
        send: sendKeepingFocus(dialog),
        whileSending: () => {
          expect(cancel).toBeDisabled();
        },
      });
      expect(cancel).toBeEnabled();
      // As before the fix: a control that works again when the answer comes keeps the focus.
      if (browser === 'sem o focus fixup') expect(cancel).toHaveFocus();
      else expect(saveButton(dialog)).toHaveFocus();
    });
  },
);

describe.each(BROWSERS)(
  'qa: foco fora do formulário mas dentro da janela, como antes da correção (navegador %s; § 6.7, #144)',
  (browser) => {
    beforeEach(() => {
      useBrowser(browser);
    });

    it('rn016 409 da trava com o foco no conteúdo da janela (um clique no título): fica lá', async () => {
      const { user } = await openEvents();
      const dialog = await openEdit(user, CHILDREN_NAME);
      await changeProfile(user, dialog);
      expect(dialog).toHaveAttribute('tabindex', '-1');

      await refused(
        user,
        dialog,
        holdPut(answer(409, MSG_EVENT_PROFILE_LOCKED)),
        MSG_EVENT_PROFILE_LOCKED,
        {
          whileSending: async () => {
            await user.click(within(dialog).getByRole('heading', { name: 'Editar evento' }));
            expect(dialog).toHaveFocus();
          },
        },
      );
      expect(profileSelect(dialog)).toBeDisabled();
      expect(dialog).toHaveFocus();
    });

    it('rn016 409 da trava com o foco no X "Fechar", desabilitado enquanto o pedido ia: fica no X (ou vai a "Salvar" se o navegador o tirou)', async () => {
      const { user } = await openEvents();
      const dialog = await openEdit(user, CHILDREN_NAME);
      await changeProfile(user, dialog);
      const close = within(dialog).getByRole('button', { name: 'Fechar' });
      expect(saveButton(dialog).form).not.toBeNull();
      expect(saveButton(dialog).form?.contains(close)).toBe(false);
      act(() => {
        close.focus();
      });

      await refused(
        user,
        dialog,
        holdPut(answer(409, MSG_EVENT_PROFILE_LOCKED)),
        MSG_EVENT_PROFILE_LOCKED,
        {
          send: sendKeepingFocus(dialog),
          whileSending: () => {
            expect(close).toBeDisabled();
          },
        },
      );
      expect(close).toBeEnabled();
      expect(profileSelect(dialog)).toBeDisabled();
      if (browser === 'sem o focus fixup') expect(close).toHaveFocus();
      else expect(saveButton(dialog)).toHaveFocus();
    });
  },
);

describe.each(BROWSERS)(
  'qa: o efeito do foco roda uma vez por recusa (navegador %s; § 6.7, #144)',
  (browser) => {
    beforeEach(() => {
      useBrowser(browser);
    });

    it('rn016 409 da trava com o foco no perfil: "Salvar" recebe o foco uma vez; depois, Situação, digitação e releituras não o puxam', async () => {
      const { user, queryClient } = await openEvents();
      const dialog = await openEdit(user, CHILDREN_NAME);
      await changeProfile(user, dialog);
      const save = saveButton(dialog);
      let focusSave: MockInstance<HTMLButtonElement['focus']> | undefined;

      await refused(
        user,
        dialog,
        holdPut(answer(409, MSG_EVENT_PROFILE_LOCKED)),
        MSG_EVENT_PROFILE_LOCKED,
        {
          whileSending: async () => {
            await user.click(profileSelect(dialog));
            // From here on, only the form's effect gives "Salvar" the focus.
            focusSave = vi.spyOn(save, 'focus');
          },
        },
      );
      expect(profileSelect(dialog)).toBeDisabled();
      expect(save).toHaveFocus();
      expect(focusSave).toHaveBeenCalledTimes(1);

      await user.click(statusSelect(dialog));
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      await settle();
      expect(statusSelect(dialog)).toHaveFocus();

      const name = field(dialog, /^Nome/);
      await user.click(name);
      await user.type(name, ' extra');
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      await settle();
      expect(name).toHaveFocus();
      expect(focusSave).toHaveBeenCalledTimes(1);
      expect(profileSelect(dialog)).toBeDisabled();
    });
  },
);
