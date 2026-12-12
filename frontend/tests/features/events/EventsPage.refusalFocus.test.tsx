/**
 * Events screen (§ 6.5, § 6.7, RN016; #144, step 4d-2): the focus after a refusal of the API in
 * "Novo evento" and "Editar evento". "Salvar" is disabled while the request goes, and a browser
 * takes the focus away from it (`emulateFocusFixup`); after any refusal a lost focus goes back
 * into the dialog: to the field the refusal is about (the profile, or the field of a 400 such as
 * the name's), or else to "Salvar", for a new try. A focus on a control the refusal disabled (the
 * profile after the 409 of the lock) counts as lost too. A focus the examiner put elsewhere in the
 * dialog while the request went, on a control that works, stays there. The refusals of the
 * profile keep their own cases in `EventsPage.profile.test.tsx`.
 *
 * The state while a request is on its way is checked with the response held (`gate`), never
 * with a delay.
 */
import { waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MSG_EVENT_PROFILE_COPYING, MSG_EVENT_PROFILE_LOCKED } from '../../../src/api/queries';
import { MOCK_PROFILE_IDS, createMockDb } from '../../../src/mocks/data';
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

const SENSEI = MOCK_PROFILE_IDS.ready;
const CHILDREN_NAME = 'Exame infantil/2026';
const OPEN_NAME = 'Exame novembro/2026';
const TRY_AGAIN = 'Outra alteração está em andamento. Tente de novo.';
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const CLOSING_REFUSED =
  'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.';
const NAME_TOO_LONG = 'Nome: máximo de 80 caracteres';
const STATUS_INVALID = 'Situação: valor inválido';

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

function answer(status: number, message: string): () => Response {
  return () => HttpResponse.json({ message }, { status });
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

function saveButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

function profileSelect(dialog: HTMLElement): HTMLSelectElement {
  return within(dialog).getByRole<HTMLSelectElement>('combobox', {
    name: /^Perfil de requisitos/,
  });
}

/**
 * Sends with `send` (a click on "Salvar" by default), waits while "Salvar" is disabled (the focus
 * fell on the page), runs `whileSending`, lets the refusal come and waits for its `message`, for
 * "Salvar" to be back and for the form's effects.
 */
async function refused(
  user: UserEvent,
  dialog: HTMLElement,
  request: { open: () => void },
  message: string,
  {
    send = () => user.click(saveButton(dialog)),
    whileSending,
  }: { send?: () => Promise<void>; whileSending?: () => Promise<void> } = {},
) {
  await send();
  await waitFor(() => {
    expect(saveButton(dialog)).toBeDisabled();
  });
  expect(document.activeElement).toBe(document.body);
  if (whileSending) await whileSending();
  request.open();
  await within(dialog).findByText(message);
  await waitFor(() => {
    expect(saveButton(dialog)).toBeEnabled();
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function fillNew(user: UserEvent, dialog: HTMLElement, name: string) {
  await replaceText(user, field(dialog, /^Nome/), name);
  await user.type(field(dialog, /^Data do exame/), '2026-12-05');
}

let stopFixup: () => void = () => undefined;

beforeEach(() => {
  const db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  stopFixup = emulateFocusFixup();
});

afterEach(() => {
  stopFixup();
});

describe('events screen, the focus after a refusal (§ 6.5, § 6.7, #144)', () => {
  it('rn016 409 "Outra alteração…" on a change of profile (#212): the focus on "Salvar"; Tab and Shift+Tab stay in the dialog', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await waitFor(() => {
      expect(Array.from(profileSelect(dialog).options).map((o) => o.textContent)).toContain(
        'Principal',
      );
    });
    await user.selectOptions(profileSelect(dialog), 'Principal');

    await refused(user, dialog, holdOnce('put', answer(409, TRY_AGAIN)), TRY_AGAIN);
    expect(saveButton(dialog)).toHaveFocus();
    // Above the fields, not in the profile's.
    expect(profileSelect(dialog)).not.toHaveAccessibleDescription(
      expect.stringContaining(TRY_AGAIN),
    );
    expect(profileSelect(dialog)).toHaveValue('main');

    await user.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    await user.tab();
    expect(saveButton(dialog)).toHaveFocus();
    await user.tab();
    expect(dialog).toContainElement(document.activeElement as HTMLElement | null);
  });

  it('rn016 rn008a 409 of the closing with exams in progress (#198): the focus on "Salvar", the status chosen stays', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);
    await user.selectOptions(statusSelect(dialog), 'CLOSED');

    await refused(user, dialog, holdOnce('put', answer(409, CLOSING_REFUSED)), CLOSING_REFUSED);
    expect(saveButton(dialog)).toHaveFocus();
    expect(statusSelect(dialog)).toHaveValue('CLOSED');
  });

  it('503 on "Novo evento" twice, the second with Enter: the focus back on "Salvar" both times, one alert', async () => {
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await fillNew(user, dialog, 'Exame dezembro/2026');

    await refused(user, dialog, holdOnce('post', answer(503, SYSTEM_BUSY)), SYSTEM_BUSY);
    expect(saveButton(dialog)).toHaveFocus();

    await refused(user, dialog, holdOnce('post', answer(503, SYSTEM_BUSY)), SYSTEM_BUSY, {
      send: () => user.keyboard('{Enter}'),
    });
    expect(saveButton(dialog)).toHaveFocus();
    expect(within(dialog).getAllByRole('alert')).toHaveLength(1);
    expect(field(dialog, /^Nome/)).toHaveValue('Exame dezembro/2026');
  });

  it('400 of the name (the API counts another way than the screen): the focus on "Nome", the message above the fields', async () => {
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await fillNew(user, dialog, 'Exame dezembro/2026');

    await refused(user, dialog, holdOnce('post', answer(400, NAME_TOO_LONG)), NAME_TOO_LONG);
    expect(field(dialog, /^Nome/)).toHaveFocus();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Não foi possível salvar');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(NAME_TOO_LONG);
  });

  it('a focus the examiner put on "Nome" while the request went stays there (503, then a 400 of the status)', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);
    const name = field(dialog, /^Nome/);

    await refused(user, dialog, holdOnce('put', answer(503, SYSTEM_BUSY)), SYSTEM_BUSY, {
      whileSending: () => user.click(name),
    });
    expect(name).toHaveFocus();

    // A refusal about another field: the focus the examiner put somewhere stays there too.
    await refused(user, dialog, holdOnce('put', answer(400, STATUS_INVALID)), STATUS_INVALID, {
      whileSending: () => user.click(name),
    });
    expect(name).toHaveFocus();
    expect(statusSelect(dialog)).not.toHaveFocus();
  });

  it('rn016 a refusal of the profile with the focus put on "Situação" while it went: the focus stays, the message in the field', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, OPEN_NAME);
    await waitFor(() => {
      expect(Array.from(profileSelect(dialog).options).map((o) => o.textContent)).toContain(
        'Perfil do Sensei',
      );
    });
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');

    await refused(
      user,
      dialog,
      holdOnce('put', answer(409, MSG_EVENT_PROFILE_COPYING)),
      MSG_EVENT_PROFILE_COPYING,
      { whileSending: () => user.click(statusSelect(dialog)) },
    );
    expect(statusSelect(dialog)).toHaveFocus();
    expect(profileSelect(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(MSG_EVENT_PROFILE_COPYING),
    );
    expect(profileSelect(dialog)).toHaveValue(SENSEI);
  });

  it('rn016 the 409 of the lock with the focus put on "Situação" while it went: the focus stays there, the profile read only', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await waitFor(() => {
      expect(Array.from(profileSelect(dialog).options).map((o) => o.textContent)).toContain(
        'Principal',
      );
    });
    const loaded = profileSelect(dialog).value;
    await user.selectOptions(profileSelect(dialog), 'Principal');

    await refused(
      user,
      dialog,
      holdOnce('put', answer(409, MSG_EVENT_PROFILE_LOCKED)),
      MSG_EVENT_PROFILE_LOCKED,
      { whileSending: () => user.click(statusSelect(dialog)) },
    );
    // Only a focus on a control the refusal disabled counts as lost: "Situação" still works.
    expect(statusSelect(dialog)).toHaveFocus();
    expect(profileSelect(dialog)).toBeDisabled();
    expect(profileSelect(dialog)).toHaveValue(loaded);
  });

  it('rn016 the 409 of the lock with the focus put on the profile while it went: "Salvar", not the field made read only; Tab and Shift+Tab stay in the dialog', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await waitFor(() => {
      expect(Array.from(profileSelect(dialog).options).map((o) => o.textContent)).toContain(
        'Principal',
      );
    });
    await user.selectOptions(profileSelect(dialog), 'Principal');

    // This file's fixup only handles buttons: the select keeps the focus once disabled, as in a
    // browser without the rule (the regression `144-foco-no-perfil-desabilitado-apos-trava` also
    // checks a browser with it).
    await refused(
      user,
      dialog,
      holdOnce('put', answer(409, MSG_EVENT_PROFILE_LOCKED)),
      MSG_EVENT_PROFILE_LOCKED,
      { whileSending: () => user.click(profileSelect(dialog)) },
    );
    expect(profileSelect(dialog)).toBeDisabled();
    expect(saveButton(dialog)).toHaveFocus();

    await user.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    await user.tab();
    expect(saveButton(dialog)).toHaveFocus();
    await user.tab();
    expect(dialog).toContainElement(document.activeElement as HTMLElement | null);
  });
});
