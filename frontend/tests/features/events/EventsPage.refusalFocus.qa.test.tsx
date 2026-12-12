/**
 * Cobertura do qa-frontend no reteste da etapa 4d-2 do #144 (§ 6.5, § 6.7, RN016): o foco depois
 * de qualquer recusa da API em "Novo evento" e "Editar evento" (`EventForm`, `refusedField`), além
 * dos testes da correção. Um foco posto fora da janela (um aviso por cima dela) não é puxado; as
 * re-renderizações sem recusa nova (digitar, mudar a situação, perfis e eventos relidos, a crítica
 * da tela depois de uma recusa) não mexem no foco; o 409 da trava com o foco perdido leva o foco a
 * "Salvar", com o Tab na janela (com o foco no próprio campo de perfil, que fica desabilitado:
 * `tests/regression/144-foco-no-perfil-desabilitado-apos-trava.test.tsx`); um 400 ou 404 do perfil
 * com o campo só leitura também vai a "Salvar"; e, recusa por recusa (400 de cada campo, 404 do evento, 403, sem
 * conexão, 400 sem mensagem, 400 da data imutável), o foco no lugar certo, com Tab e Shift+Tab
 * dentro da janela.
 *
 * A resposta fica presa (`holdOnce`) enquanto o pedido vai, nunca com espera de tempo.
 */
import { act, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MSG_EVENT_PROFILE_LOCKED, MSG_PROFILE_NOT_FOUND } from '../../../src/api/queries';
import { createMockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import {
  EVENTS_URL,
  field,
  gate,
  openEdit,
  openEvents,
  openNew,
  replaceText,
  statusSelect,
} from './helpers';

const CHILDREN_NAME = 'Exame infantil/2026';
const OPEN_NAME = 'Exame novembro/2026';
const CLOSED_NAME = 'Exame março/2026';
const TRY_AGAIN = 'Outra alteração está em andamento. Tente de novo.';
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const NETWORK = 'Não foi possível falar com o servidor. Verifique a conexão e tente de novo.';

/**
 * jsdom does not apply the HTML "focus fixup" rule: in a browser, a focused control that becomes
 * disabled ("Salvar" with Mantine's `loading`, the profile select read only after the lock) loses
 * the focus to the body. This does the same here, for any control.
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

/** Holds the next write of an event until `open()`; then it answers `reply()`. Only once. */
function holdOnce(method: 'post' | 'put', reply: () => Response): { open: () => void } {
  const held = gate();
  const url = method === 'post' ? EVENTS_URL : `${EVENTS_URL}/:id`;
  server.use(
    http[method](
      url,
      async () => {
        await held.wait;
        return reply();
      },
      { once: true },
    ),
  );
  return { open: held.release };
}

function answer(status: number, message: string | null): () => Response {
  return () => HttpResponse.json(message === null ? {} : { message }, { status });
}

function saveButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

function profileSelect(dialog: HTMLElement): HTMLSelectElement {
  return within(dialog).getByRole<HTMLSelectElement>('combobox', {
    name: /^Perfil de requisitos/,
  });
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

/** Sends with "Salvar", runs `whileSending`, lets the refusal come and the form's effects run. */
async function refused(
  user: UserEvent,
  dialog: HTMLElement,
  request: { open: () => void },
  message: string,
  whileSending?: () => Promise<void> | void,
) {
  await user.click(saveButton(dialog));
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

async function fillNew(user: UserEvent, dialog: HTMLElement) {
  await replaceText(user, field(dialog, /^Nome/), 'Exame dezembro/2026');
  await user.type(field(dialog, /^Data do exame/), '2026-12-05');
}

/** Tab, then Shift+Tab twice: where the focus was after each step (inside the dialog or not). */
async function tabsStayInside(user: UserEvent, dialog: HTMLElement): Promise<boolean[]> {
  const inside: boolean[] = [];
  await user.tab();
  inside.push(dialog.contains(document.activeElement));
  await user.tab({ shift: true });
  inside.push(dialog.contains(document.activeElement));
  await user.tab({ shift: true });
  inside.push(dialog.contains(document.activeElement));
  return inside;
}

let stopFixup: () => void = () => undefined;

beforeEach(() => {
  const db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  stopFixup = emulateFocusFixup();
});

afterEach(() => {
  stopFixup();
  document.querySelectorAll('[data-qa-outside]').forEach((element) => {
    element.remove();
  });
});

describe('qa: o foco depois de uma recusa na janela do evento não é roubado (§ 6.7, #144)', () => {
  it('um foco posto fora da janela enquanto o pedido ia (um aviso por cima dela) fica lá', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);
    const outside = document.createElement('button');
    outside.textContent = 'Fechar aviso';
    outside.setAttribute('data-qa-outside', '');
    document.body.append(outside);

    await refused(user, dialog, holdOnce('put', answer(409, TRY_AGAIN)), TRY_AGAIN, () => {
      act(() => {
        outside.focus();
      });
    });
    expect(outside).toHaveFocus();
  });

  it('depois da recusa, digitar, mudar a situação e reler perfis e eventos não mexem no foco', async () => {
    const { user, queryClient } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);

    await refused(user, dialog, holdOnce('put', answer(503, SYSTEM_BUSY)), SYSTEM_BUSY);
    expect(saveButton(dialog)).toHaveFocus();

    const name = field(dialog, /^Nome/);
    await user.click(name);
    await user.type(name, ' extra');
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await settle();
    expect(name).toHaveFocus();

    await user.selectOptions(statusSelect(dialog), 'CLOSED');
    statusSelect(dialog).focus();
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await settle();
    expect(statusSelect(dialog)).toHaveFocus();
  });

  it('um foco que saiu para a página depois da recusa não é puxado de novo por uma releitura', async () => {
    const { user, queryClient } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);

    await refused(user, dialog, holdOnce('put', answer(409, TRY_AGAIN)), TRY_AGAIN);
    expect(saveButton(dialog)).toHaveFocus();

    act(() => {
      (document.activeElement as HTMLElement).blur();
    });
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await settle();
    // The effect runs once per refusal: an unrelated render does not run it again.
    expect(document.activeElement).toBe(document.body);
  });

  it('a crítica da tela depois de uma recusa: o foco no campo inválido, não em "Salvar"', async () => {
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await fillNew(user, dialog);

    await refused(user, dialog, holdOnce('post', answer(503, SYSTEM_BUSY)), SYSTEM_BUSY);
    expect(saveButton(dialog)).toHaveFocus();

    await replaceText(user, field(dialog, /^Nome/), '');
    await user.click(saveButton(dialog));
    await settle();
    expect(field(dialog, /^Nome/)).toHaveFocus();
  });
});

describe('qa: a recusa do perfil continua como era (§ 6.5, RN016, #144)', () => {
  // The lock with the focus on the profile select itself: `144-foco-no-perfil-desabilitado-apos-
  // trava.test.tsx` (regression).
  it('rn016 409 da trava com o foco perdido na página: "Salvar", e Tab e Shift+Tab na janela', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await waitFor(() => {
      expect(Array.from(profileSelect(dialog).options).map((o) => o.textContent)).toContain(
        'Principal',
      );
    });
    await user.selectOptions(profileSelect(dialog), 'Principal');

    await refused(
      user,
      dialog,
      holdOnce('put', answer(409, MSG_EVENT_PROFILE_LOCKED)),
      MSG_EVENT_PROFILE_LOCKED,
    );
    expect(profileSelect(dialog)).toBeDisabled();
    expect(saveButton(dialog)).toHaveFocus();
    expect(await tabsStayInside(user, dialog)).toEqual([true, true, true]);
  });

  it('rn016 400 do perfil com o campo só leitura (evento com exames): o foco vai para "Salvar", não para o campo desabilitado', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);
    expect(profileSelect(dialog)).toBeDisabled();

    await refused(
      user,
      dialog,
      holdOnce('put', answer(400, 'Perfil: valor inválido')),
      'Perfil: valor inválido',
    );
    expect(saveButton(dialog)).toHaveFocus();
  });

  it('rn016 404 do perfil com o campo só leitura: o foco vai para "Salvar"', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);

    await refused(
      user,
      dialog,
      holdOnce('put', answer(404, MSG_PROFILE_NOT_FOUND)),
      MSG_PROFILE_NOT_FOUND,
    );
    expect(saveButton(dialog)).toHaveFocus();
  });
});

type Target = 'Nome' | 'Data do exame' | 'Situação' | 'Salvar';

interface Case {
  title: string;
  dialog: 'new' | 'edit';
  reply: () => Response;
  /** The message on the screen. */
  shown: string;
  target: Target;
}

const CASES: readonly Case[] = [
  {
    title: 'Novo evento, 400 "Campo obrigatório: Nome"',
    dialog: 'new',
    reply: answer(400, 'Campo obrigatório: Nome'),
    shown: 'Campo obrigatório: Nome',
    target: 'Nome',
  },
  {
    title: 'Novo evento, 400 "Campo obrigatório: Data do exame"',
    dialog: 'new',
    reply: answer(400, 'Campo obrigatório: Data do exame'),
    shown: 'Campo obrigatório: Data do exame',
    target: 'Data do exame',
  },
  {
    title: 'Novo evento, 400 "Data do exame: data inválida (use AAAA-MM-DD)"',
    dialog: 'new',
    reply: answer(400, 'Data do exame: data inválida (use AAAA-MM-DD)'),
    shown: 'Data do exame: data inválida (use AAAA-MM-DD)',
    target: 'Data do exame',
  },
  {
    title: 'Novo evento, 400 "Situação: valor inválido"',
    dialog: 'new',
    reply: answer(400, 'Situação: valor inválido'),
    shown: 'Situação: valor inválido',
    target: 'Situação',
  },
  {
    title: 'Novo evento, 400 sem mensagem ("Dados inválidos.")',
    dialog: 'new',
    reply: answer(400, null),
    shown: 'Dados inválidos.',
    target: 'Salvar',
  },
  {
    title: 'Novo evento, sem conexão',
    dialog: 'new',
    reply: () => HttpResponse.error(),
    shown: NETWORK,
    target: 'Salvar',
  },
  {
    title: 'Editar evento, 400 "Nome: máximo de 80 caracteres"',
    dialog: 'edit',
    reply: answer(400, 'Nome: máximo de 80 caracteres'),
    shown: 'Nome: máximo de 80 caracteres',
    target: 'Nome',
  },
  {
    title: 'Editar evento, 404 "Evento não encontrado"',
    dialog: 'edit',
    reply: answer(404, 'Evento não encontrado'),
    shown: 'Evento não encontrado',
    target: 'Salvar',
  },
  {
    title: 'Editar evento, 403',
    dialog: 'edit',
    reply: answer(403, 'Esta área é dos examinadores'),
    shown: 'Esta área é dos examinadores',
    target: 'Salvar',
  },
  {
    title: 'Editar evento, 400 "A data do evento não pode ser alterada"',
    dialog: 'edit',
    reply: answer(400, 'A data do evento não pode ser alterada'),
    shown: 'A data do evento não pode ser alterada',
    target: 'Salvar',
  },
];

function targetOf(dialog: HTMLElement, target: Target): HTMLElement {
  if (target === 'Salvar') return saveButton(dialog);
  if (target === 'Situação') return statusSelect(dialog);
  return field(dialog, target === 'Nome' ? /^Nome/ : /^Data do exame/);
}

describe('qa: recusa por recusa, o foco no lugar certo e o Tab dentro da janela (§ 6.5, § 6.7, #144)', () => {
  for (const item of CASES) {
    it(`${item.title}: o foco em "${item.target}", Tab e Shift+Tab na janela`, async () => {
      const { user } = await openEvents();
      const dialog = item.dialog === 'new' ? await openNew(user) : await openEdit(user, OPEN_NAME);
      if (item.dialog === 'new') await fillNew(user, dialog);

      await refused(
        user,
        dialog,
        holdOnce(item.dialog === 'new' ? 'post' : 'put', item.reply),
        item.shown,
      );
      expect(targetOf(dialog, item.target)).toHaveFocus();
      // The message above the fields, the only alert.
      expect(within(dialog).getAllByRole('alert')).toHaveLength(1);
      expect(await tabsStayInside(user, dialog)).toEqual([true, true, true]);
    });
  }
});
