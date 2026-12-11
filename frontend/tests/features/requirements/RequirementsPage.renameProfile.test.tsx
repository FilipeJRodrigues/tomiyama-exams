/**
 * "Renomear" on the requirements screen (§ 6.5, § 3.2.1, RN017, #144, step 4c-1): any examiner
 * (the admin master too) renames the profile shown when it is not the main one nor being deleted,
 * also while it copies; the limit of 3 profiles does not touch it. The profile stays chosen under
 * its new name, where the API lists it, with a notice; a read of the profiles started before the
 * 200 never takes the old name back. Refusals: about the name, in the field; the profile gone,
 * being deleted or the main one, the message and only "Fechar"; anything else, the message and a
 * new try.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../../src/api/queries';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import { compareByName } from '../../../src/lib/text';
import {
  MOCK_PROFILE_IDS,
  createMockDb,
  mockRequirements,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { holdExitTransitions } from '../../exitTransitions';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import { beltFilter, openRequirements, replaceText } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const LIMIT = 'Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro.';
const NAME_TAKEN = 'Já existe um perfil de requisitos com este nome';
const NOT_FOUND = 'Perfil de requisitos não encontrado';
const DELETING = 'O perfil está sendo excluído';
const BUSY = 'Os perfis de requisitos estão sendo alterados por outra pessoa. Tente de novo.';
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const NO_CONNECTION = 'Não foi possível falar com o servidor. Verifique a conexão e tente de novo.';
const FAILURE = 'Não foi possível renomear o perfil';
const HINT = 'Até 60 caracteres, sem repetir o nome de outro perfil.';
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;
const TOTAL = mockRequirements.length;

let db: MockDb;

function profileSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'Perfil de requisitos' });
}

function profileOptions(): (string | null)[] {
  return within(profileSelect())
    .getAllByRole('option')
    .map((option) => option.textContent);
}

function profileState(): HTMLElement {
  const box = document.querySelector<HTMLElement>('[data-profile-state]');
  if (!box) throw new Error('sem o estado do perfil');
  return box;
}

function stored(id: string): RequirementProfile {
  const profile = db.requirementProfiles.find((item) => item.id === id);
  if (!profile) throw new Error(`sem o perfil ${id}`);
  return profile;
}

/** The profiles as the API lists them now (the main one first, then by name). */
function listedNow(): RequirementProfile[] {
  return [
    { ...MAIN_PROFILE },
    ...[...db.requirementProfiles].sort(compareByName).map((profile) => ({ ...profile })),
  ];
}

function renameButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Renomear' });
}

function queryRenameButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Renomear' });
}

function newProfileButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Novo perfil' });
}

function renamedNotice(name: string): string {
  return `Perfil renomeado para “${name}”.`;
}

/** Opens the screen and waits for the profiles ("Novo perfil" comes with them). */
async function openScreen(role: 'master' | 'examiner' = 'examiner') {
  const result = await openRequirements(role);
  await screen.findByRole('button', { name: 'Novo perfil' });
  return result;
}

/** Chooses a profile in the select by its option and waits for "Renomear" (or its absence). */
async function choose(user: UserEvent, option: string) {
  await user.selectOptions(profileSelect(), option);
  await waitFor(() => {
    expect(profileSelect().selectedOptions[0]?.textContent).toBe(option);
  });
}

async function openDialog(user: UserEvent): Promise<HTMLElement> {
  await user.click(renameButton());
  return screen.findByRole('dialog', { name: 'Renomear perfil' });
}

function nameField(dialog: HTMLElement): HTMLInputElement {
  return within(dialog).getByRole('textbox', { name: /^Nome/ });
}

function saveButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

/** The "Fechar" of a final refusal, not the one of the dialog's header. */
function closeButton(dialog: HTMLElement): HTMLElement {
  const button = within(dialog)
    .getAllByRole('button', { name: 'Fechar' })
    .find((item) => item.textContent === 'Fechar');
  if (!button) throw new Error('sem o botão Fechar da recusa');
  return button;
}

async function dialogGone() {
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
}

/** Renames the profile shown and waits for the dialog to close. */
async function rename(user: UserEvent, name: string) {
  const dialog = await openDialog(user);
  await replaceText(user, nameField(dialog), name);
  await user.click(saveButton(dialog));
  await dialogGone();
}

interface ProfileWrite {
  url: string;
  body: unknown;
}

/** Records every `PUT /requirement-profiles/{id}` and lets the mock answer. */
function recordRenames(): ProfileWrite[] {
  const writes: ProfileWrite[] = [];
  server.use(
    http.put(`${PROFILES_URL}/:id`, async ({ request }) => {
      const text = await request.clone().text();
      writes.push({ url: request.url, body: text ? (JSON.parse(text) as unknown) : null });
      return undefined;
    }),
  );
  return writes;
}

/** Holds every `PUT /requirement-profiles/{id}` until `release()`; the mock answers then. */
function holdRename() {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const control = {
    count: 0,
    release: () => {
      open();
    },
  };
  server.use(
    http.put(`${PROFILES_URL}/:id`, async () => {
      control.count += 1;
      await gate;
      return undefined;
    }),
  );
  return control;
}

/** Counts every `GET /requirement-profiles` (the list), letting the mock answer. */
function countProfileLists(): { count: number } {
  const lists = { count: 0 };
  server.use(
    http.get(PROFILES_URL, () => {
      lists.count += 1;
      return undefined;
    }),
  );
  return lists;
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

/**
 * The clock of the reread (`setInterval`), `Date` and `performance` (the clock of what the session
 * did a moment ago, `profileClock`), moved only by `passTime`. While it is held, the animation
 * frames run on `setTimeout` (not held), so the dialogs open and close as usual.
 */
function holdClock() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
  const request = Object.getOwnPropertyDescriptor(window, 'requestAnimationFrame');
  const cancel = Object.getOwnPropertyDescriptor(window, 'cancelAnimationFrame');
  Object.defineProperty(window, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: (callback: FrameRequestCallback) =>
      window.setTimeout(() => {
        callback(performance.now());
      }, 16),
  });
  Object.defineProperty(window, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: (handle: number) => {
      window.clearTimeout(handle);
    },
  });
  onTestFinished(() => {
    for (const [name, original] of [
      ['requestAnimationFrame', request],
      ['cancelAnimationFrame', cancel],
    ] as const) {
      if (original) Object.defineProperty(window, name, original);
      else Reflect.deleteProperty(window, name);
    }
  });
}

function passTime(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function windowRefocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

/** A gate for a read held on its way: `open()` lets it land. */
function gate() {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    promise,
    open: () => {
      open();
    },
  };
}

describe('"Renomear" (§ 6.5, #144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('the button', () => {
    it('rn017 is not offered for the main profile, to the master nor to another examiner', async () => {
      await openScreen('examiner');
      expect(profileSelect()).toHaveValue('main');
      expect(queryRenameButton()).toBeNull();
    });

    it('rn017 is not offered for the main profile to the admin master either', async () => {
      await openScreen('master');
      expect(profileSelect()).toHaveValue('main');
      expect(queryRenameButton()).toBeNull();
    });

    it('rn017 is offered for a ready profile, after "Novo perfil"; the limit of 3 profiles does not touch it', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const button = renameButton();
      expect(button).toBeEnabled();
      // "Novo perfil" is not offered (3 profiles), with the reason; "Renomear" has none.
      expect(newProfileButton()).toBeDisabled();
      expect(newProfileButton()).toHaveAccessibleDescription(LIMIT);
      expect(button).not.toHaveAccessibleDescription();
      expect(
        newProfileButton().compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      // The pencil is decorative: the button is named by its text.
      expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    });

    it('rn017 is offered while the profile copies, the copy going on or stalled', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      expect(await within(profileState()).findByText(/^Copiando…/)).toBeInTheDocument();
      expect(renameButton()).toBeEnabled();
    });

    it('rn017 is offered beside "Retomar cópia" when the copy is stalled', async () => {
      db = createMockDb({ requirementProfiles: true, stalledCopy: true });
      server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil de verão (cópia parada)');
      expect(screen.getByRole('button', { name: 'Retomar cópia' })).toBeEnabled();
      expect(renameButton()).toBeEnabled();
    });

    it.each([
      { case: 'going on', stalled: false, option: 'Perfil do Sensei (excluindo)' },
      { case: 'stalled', stalled: true, option: 'Perfil do Sensei (exclusão parada)' },
    ])(
      'rn017 is not offered for a profile being deleted (the deletion $case)',
      async ({ stalled, option }) => {
        stored(SENSEI).status = 'DELETING';
        stored(SENSEI).delete_stalled = stalled;
        const { user } = await openScreen('examiner');
        await choose(user, option);
        expect(queryRenameButton()).toBeNull();
        expect(newProfileButton()).toBeInTheDocument();
      },
    );

    it('rn017 goes away when the profile shown starts being deleted (the profiles reload)', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      expect(renameButton()).toBeInTheDocument();
      stored(SENSEI).status = 'DELETING';
      windowRefocus();
      await waitFor(() => {
        expect(queryRenameButton()).toBeNull();
      });
      expect(profileOptions()).toContain('Perfil do Sensei (excluindo)');
    });

    it('the keyboard alone: Tab from the select to "Renomear", Enter opens, Enter in the name sends; the focus comes back', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      act(() => {
        profileSelect().focus();
      });
      // "Novo perfil" is disabled (3 profiles): out of the Tab order.
      await user.tab();
      expect(renameButton()).toHaveFocus();
      await user.keyboard('{Enter}');
      const dialog = await screen.findByRole('dialog', { name: 'Renomear perfil' });
      await waitFor(() => {
        expect(nameField(dialog)).toHaveFocus();
      });
      await user.tab();
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
      await user.tab();
      expect(saveButton(dialog)).toHaveFocus();
      await user.click(nameField(dialog));
      await user.clear(nameField(dialog));
      await user.keyboard('Faixa preta 2027{Enter}');
      await dialogGone();
      expect(stored(SENSEI).name).toBe('Faixa preta 2027');
      expect(renameButton()).toHaveFocus();
      // Then "Excluir" (#144, step 4c-2: the ready profile may be deleted), then the belt filter.
      await user.tab();
      expect(screen.getByRole('button', { name: 'Excluir' })).toHaveFocus();
      await user.tab();
      expect(beltFilter()).toHaveFocus();
    });
  });

  describe('the dialog', () => {
    it('opens with the name of the profile, the focus in it; Esc and "Cancelar" close it without sending, the focus back on "Renomear"', async () => {
      const writes = recordRenames();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      let dialog = await openDialog(user);
      await waitFor(() => {
        expect(nameField(dialog)).toHaveFocus();
      });
      expect(nameField(dialog)).toHaveValue('Perfil do Sensei');
      expect(nameField(dialog)).toBeRequired();
      expect(nameField(dialog)).toHaveAccessibleDescription(HINT);
      expect(within(dialog).getByRole('form', { name: 'Renomear perfil' })).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeEnabled();
      expect(saveButton(dialog)).toBeEnabled();

      await replaceText(user, nameField(dialog), 'Outro nome');
      await user.keyboard('{Escape}');
      await dialogGone();
      expect(renameButton()).toHaveFocus();

      dialog = await openDialog(user);
      // A new opening starts again from the profile's name.
      expect(nameField(dialog)).toHaveValue('Perfil do Sensei');
      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      await dialogGone();
      expect(renameButton()).toHaveFocus();
      expect(writes).toEqual([]);
      expect(stored(SENSEI).name).toBe('Perfil do Sensei');
    });

    it('rn017 checks the name before sending: required, up to 60 characters, not the name of another profile without case and accents ("Principal" included)', async () => {
      const writes = recordRenames();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      for (const [name, message] of [
        ['   ', 'Informe o nome.'],
        ['a'.repeat(61), 'Use no máximo 60 caracteres.'],
        ['PERFIL DE VERAO', NAME_TAKEN],
        ['principal', NAME_TAKEN],
      ] as const) {
        await replaceText(user, nameField(dialog), name);
        expect(within(dialog).queryByText(message)).not.toBeInTheDocument();
        await user.click(saveButton(dialog));
        expect(await within(dialog).findByText(message)).toBeInTheDocument();
        expect(nameField(dialog)).toHaveFocus();
        expect(nameField(dialog)).toBeInvalid();
      }
      expect(writes).toEqual([]);
      // Not as an alert above the field: the message is the field's.
      expect(within(dialog).queryByRole('alert')).toBeNull();
    });

    it('"Salvar" with the name as it is closes without sending and without a notice', async () => {
      const writes = recordRenames();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), '  Perfil do Sensei ');
      await user.click(saveButton(dialog));
      await dialogGone();
      expect(writes).toEqual([]);
      expect(screen.queryByText(/^Perfil renomeado/)).toBeNull();
      expect(renameButton()).toHaveFocus();
    });
  });

  describe('renaming', () => {
    it('rn017 the PUT; the profile stays chosen under its new name, where the API lists it, with the notice; the focus back on "Renomear"', async () => {
      const writes = recordRenames();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const table = await screen.findByRole('table', { name: 'Requisitos' });
      await rename(user, '  Álvaro ');

      expect(writes).toEqual([{ url: `${PROFILES_URL}/${SENSEI}`, body: { name: 'Álvaro' } }]);
      expect(profileSelect()).toHaveValue(SENSEI);
      // The main one first, then by name without case and accents: "Álvaro" before "Perfil".
      expect(profileOptions()).toEqual(['Principal', 'Álvaro', 'Perfil de verão (copiando)']);
      const notice = screen.getByText(renamedNotice('Álvaro'));
      expect(notice.closest('[role="status"]')).not.toBeNull();
      expect(renameButton()).toHaveFocus();
      // The items of the profile stay on the screen, editable.
      expect(screen.getByRole('table', { name: 'Requisitos' })).toBe(table);
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('rn017 its own name in another case or accents is sent and accepted', async () => {
      const writes = recordRenames();
      const { user } = await openScreen('master');
      await choose(user, 'Perfil do Sensei');
      await rename(user, 'PERFIL DO SENSÉI');
      expect(writes.map((write) => write.body)).toEqual([{ name: 'PERFIL DO SENSÉI' }]);
      expect(profileOptions()).toEqual([
        'Principal',
        'Perfil de verão (copiando)',
        'PERFIL DO SENSÉI',
      ]);
      expect(screen.getByText(renamedNotice('PERFIL DO SENSÉI'))).toBeInTheDocument();
    });

    it('rn017 a profile copying is renamed; the copy goes on, read again, under the new name', async () => {
      holdClock();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      await rename(user, 'Perfil de inverno');
      expect(profileSelect()).toHaveValue(SUMMER);
      expect(profileOptions()).toEqual([
        'Principal',
        'Perfil de inverno (copiando)',
        'Perfil do Sensei',
      ]);
      expect(within(profileState()).getByText(`Copiando… (8 de ${String(TOTAL)})`)).toBeVisible();
      expect(screen.getByText(renamedNotice('Perfil de inverno'))).toBeInTheDocument();

      passTime(PROFILE_REREAD_MS);
      expect(
        await within(profileState()).findByText(`Copiando… (16 de ${String(TOTAL)})`),
      ).toBeInTheDocument();
      expect(profileOptions()).toContain('Perfil de inverno (copiando)');
    });

    it('sends one PUT for a double click and for Enter while it is on its way; nothing closes the dialog meanwhile', async () => {
      const put = holdRename();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'Álvaro');
      await user.dblClick(saveButton(dialog));
      await waitFor(() => {
        expect(put.count).toBe(1);
      });
      await user.click(nameField(dialog));
      await user.keyboard('{Enter}');
      await user.keyboard('{Escape}');
      expect(screen.getByRole('dialog', { name: 'Renomear perfil' })).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeDisabled();
      expect(within(dialog).getByRole('button', { name: 'Fechar' })).toBeDisabled();

      put.release();
      await dialogGone();
      expect(put.count).toBe(1);
      expect(stored(SENSEI).name).toBe('Álvaro');
    });

    it('no second PUT while the dialog fades out after the 200 (Enter with another name)', async () => {
      const put = holdRename();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'Álvaro');
      await user.keyboard('{Enter}');
      await waitFor(() => {
        expect(put.count).toBe(1);
      });
      const exit = holdExitTransitions();
      put.release();
      expect(await screen.findByText(renamedNotice('Álvaro'))).toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: 'Renomear perfil' })).toBeInTheDocument();

      await replaceText(user, nameField(dialog), 'Beta');
      await user.keyboard('{Enter}');
      exit.release();
      await dialogGone();
      expect(put.count).toBe(1);
      expect(stored(SENSEI).name).toBe('Álvaro');
      expect(renameButton()).toHaveFocus();
    });
  });

  describe('reads of the profiles on their way during the rename (#144)', () => {
    it('rn017 a list started before the 200 and landing after it keeps the new name, in its place', async () => {
      const held = gate();
      let hold = false;
      server.use(
        http.get(PROFILES_URL, async () => {
          if (!hold) return undefined;
          hold = false;
          // As the server read it, before the rename; its copy seen stalled, so that the list
          // landing shows on the screen.
          const before = listedNow().map((profile) =>
            profile.id === SUMMER ? { ...profile, copy_stalled: true } : profile,
          );
          await held.promise;
          return HttpResponse.json(before);
        }),
      );
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      hold = true;
      windowRefocus();
      await rename(user, 'Álvaro');
      expect(profileOptions()).toEqual(['Principal', 'Álvaro', 'Perfil de verão (copiando)']);

      held.open();
      await waitFor(() => {
        expect(profileOptions()).toContain('Perfil de verão (cópia parada)');
      });
      expect(profileSelect()).toHaveValue(SENSEI);
      expect(profileOptions()).toEqual(['Principal', 'Álvaro', 'Perfil de verão (cópia parada)']);
      expect(screen.getByText(renamedNotice('Álvaro'))).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('a list started after the 200 goes in as read: another examiner renamed it again', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      await rename(user, 'Álvaro');
      stored(SENSEI).name = 'Zeta';
      windowRefocus();
      await waitFor(() => {
        expect(profileOptions()).toEqual(['Principal', 'Perfil de verão (copiando)', 'Zeta']);
      });
      expect(profileSelect()).toHaveValue(SENSEI);
    });

    it('rn017 the reread of a profile copying, started before the 200, keeps the new name and brings the progress', async () => {
      holdClock();
      const held = gate();
      const arrived = gate();
      let hold = true;
      server.use(
        http.get(`${PROFILES_URL}/:id`, async ({ params }) => {
          if (!hold || params.id !== SUMMER) return undefined;
          hold = false;
          // As the server read it, before the rename, with more items copied.
          const before = { ...stored(SUMMER), copied_items: 16 };
          arrived.open();
          await held.promise;
          return HttpResponse.json(before);
        }),
      );
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      passTime(PROFILE_REREAD_MS);
      // The reread is on its way (`waitFor` would not poll: the clock of `setInterval` is held).
      await act(() => arrived.promise);
      await rename(user, 'Perfil de inverno');
      expect(profileOptions()).toContain('Perfil de inverno (copiando)');

      held.open();
      expect(
        await within(profileState()).findByText(`Copiando… (16 de ${String(TOTAL)})`),
      ).toBeInTheDocument();
      expect(profileOptions()).toEqual([
        'Principal',
        'Perfil de inverno (copiando)',
        'Perfil do Sensei',
      ]);
      expect(profileSelect()).toHaveValue(SUMMER);
    });
  });

  describe('refusals of the API, in the dialog', () => {
    it('rn017 a name taken meanwhile (409): the message in the field, the dialog stays; the profiles reload; editing clears it', async () => {
      const lists = countProfileLists();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const before = lists.count;
      const dialog = await openDialog(user);
      // Another examiner renames "Perfil de verão" meanwhile: the screen does not know yet.
      stored(SUMMER).name = 'Perfil da tarde';
      await replaceText(user, nameField(dialog), 'perfil da TARDE');
      await user.click(saveButton(dialog));
      expect(await within(dialog).findByText(NAME_TAKEN)).toBeInTheDocument();
      expect(nameField(dialog)).toBeInvalid();
      expect(nameField(dialog)).toHaveAccessibleDescription(`${NAME_TAKEN} ${HINT}`);
      expect(within(dialog).queryByRole('alert')).toBeNull();
      expect(nameField(dialog)).toHaveValue('perfil da TARDE');
      await waitFor(() => {
        expect(lists.count).toBeGreaterThan(before);
      });
      await waitFor(() => {
        expect(profileOptions()).toContain('Perfil da tarde (copiando)');
      });

      // Edited, the message goes; the reloaded list now says it before sending.
      await user.type(nameField(dialog), ' ');
      expect(within(dialog).queryByText(NAME_TAKEN)).toBeNull();
      const writes = recordRenames();
      await user.click(saveButton(dialog));
      expect(await within(dialog).findByText(NAME_TAKEN)).toBeInTheDocument();
      expect(writes).toEqual([]);

      await replaceText(user, nameField(dialog), 'Perfil da noite');
      await user.click(saveButton(dialog));
      await dialogGone();
      expect(stored(SENSEI).name).toBe('Perfil da noite');
    });

    it('a 400 about the name: its message in the field', async () => {
      server.use(
        http.put(
          `${PROFILES_URL}/:id`,
          () => HttpResponse.json({ message: 'Nome: valor inválido' }, { status: 400 }),
          { once: true },
        ),
      );
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'Álvaro');
      await user.click(saveButton(dialog));
      expect(await within(dialog).findByText('Nome: valor inválido')).toBeInTheDocument();
      expect(nameField(dialog)).toBeInvalid();
      expect(saveButton(dialog)).toBeEnabled();
    });

    it('rn017 the profile gone (404): the message and only "Fechar"; the screen goes back to the main profile; closing leaves the focus on the select', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'Álvaro');
      // Another examiner deleted it meanwhile.
      db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
      await user.click(saveButton(dialog));

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(`${FAILURE}${NOT_FOUND}`);
      expect(within(dialog).queryByRole('textbox')).toBeNull();
      expect(within(dialog).queryByRole('button', { name: 'Salvar' })).toBeNull();
      expect(within(dialog).queryByRole('button', { name: 'Cancelar' })).toBeNull();
      expect(closeButton(dialog)).toBeEnabled();
      // Behind it, the screen shows the main profile, with the notice.
      await waitFor(() => {
        expect(profileSelect()).toHaveValue('main');
      });
      expect(
        screen.getByText(
          'O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.',
        ),
      ).toBeInTheDocument();
      expect(queryRenameButton()).toBeNull();

      await user.click(closeButton(dialog));
      await dialogGone();
      expect(profileSelect()).toHaveFocus();
      await waitFor(() => {
        expect(profileOptions()).toEqual(['Principal', 'Perfil de verão (copiando)']);
      });
    });

    it('rn017 a profile being deleted meanwhile (409): the message and only "Fechar"; the profiles reload and "Renomear" goes away', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'Álvaro');
      stored(SENSEI).status = 'DELETING';
      await user.click(saveButton(dialog));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(`${FAILURE}${DELETING}`);
      expect(within(dialog).queryByRole('textbox')).toBeNull();
      expect(within(dialog).queryByRole('button', { name: 'Salvar' })).toBeNull();
      await waitFor(() => {
        expect(profileOptions()).toContain('Perfil do Sensei (excluindo)');
      });
      expect(queryRenameButton()).toBeNull();
      expect(profileSelect()).toHaveValue(SENSEI);

      await user.keyboard('{Escape}');
      await dialogGone();
      expect(profileSelect()).toHaveFocus();
      expect(stored(SENSEI).name).toBe('Perfil do Sensei');
    });

    it('rn017 a 403 of the API: "Sem permissão", the message and only "Fechar"', async () => {
      const message = 'O nome do perfil principal não pode ser alterado';
      server.use(
        http.put(`${PROFILES_URL}/:id`, () => HttpResponse.json({ message }, { status: 403 }), {
          once: true,
        }),
      );
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'Álvaro');
      await user.click(saveButton(dialog));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(`Sem permissão${message}`);
      expect(within(dialog).queryByRole('button', { name: 'Salvar' })).toBeNull();
      await user.click(closeButton(dialog));
      await dialogGone();
      expect(renameButton()).toHaveFocus();
      expect(stored(SENSEI).name).toBe('Perfil do Sensei');
    });

    it('another change on its way (409), a busy system (503) and no connection: the message above the name, and "Salvar" may go again', async () => {
      const answers: (() => Response)[] = [
        () => HttpResponse.json({ message: BUSY }, { status: 409 }),
        () => HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
        () => HttpResponse.error(),
      ];
      server.use(
        http.put(`${PROFILES_URL}/:id`, () => {
          const answer = answers.shift();
          return answer ? answer() : undefined;
        }),
      );
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'Álvaro');
      for (const message of [BUSY, SYSTEM_BUSY, NO_CONNECTION]) {
        await user.click(saveButton(dialog));
        await waitFor(() => {
          expect(within(dialog).getByRole('alert')).toHaveTextContent(`${FAILURE}${message}`);
        });
        expect(
          within(dialog).getByRole('form', { name: 'Renomear perfil' }),
        ).toHaveAccessibleDescription(`${FAILURE} ${message}`);
        expect(nameField(dialog)).toHaveValue('Álvaro');
        expect(nameField(dialog)).toBeValid();
        expect(saveButton(dialog)).toBeEnabled();
      }
      await user.click(saveButton(dialog));
      await dialogGone();
      expect(stored(SENSEI).name).toBe('Álvaro');
      expect(screen.getByText(renamedNotice('Álvaro'))).toBeInTheDocument();
    });

    it('after a refusal, a focus lost while sending goes to the name, or to "Fechar" when it is all that is left', async () => {
      const stop = emulateFocusFixup();
      try {
        const { user } = await openScreen('examiner');
        await choose(user, 'Perfil do Sensei');
        const dialog = await openDialog(user);
        await replaceText(user, nameField(dialog), 'Perfil da tarde');
        stored(SUMMER).name = 'Perfil da tarde';
        let put = holdRename();
        await user.click(saveButton(dialog));
        await waitFor(() => {
          expect(saveButton(dialog)).toBeDisabled();
        });
        expect(document.activeElement).toBe(document.body);
        put.release();
        await within(dialog).findByText(NAME_TAKEN);
        await waitFor(() => {
          expect(nameField(dialog)).toHaveFocus();
        });

        await replaceText(user, nameField(dialog), 'Álvaro');
        db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
        put = holdRename();
        await user.click(saveButton(dialog));
        await waitFor(() => {
          expect(saveButton(dialog)).toBeDisabled();
        });
        put.release();
        await within(dialog).findByText(NOT_FOUND);
        await waitFor(() => {
          expect(closeButton(dialog)).toHaveFocus();
        });
        // The screen behind went back to the main profile without taking the focus.
        await waitFor(() => {
          expect(profileSelect()).toHaveValue('main');
        });
        expect(closeButton(dialog)).toHaveFocus();
      } finally {
        stop();
      }
    });

    it('the screen behind going back to the main profile while the name is on its way does not take the focus out of the dialog', async () => {
      const stop = emulateFocusFixup();
      try {
        const { user } = await openScreen('examiner');
        await choose(user, 'Perfil do Sensei');
        const dialog = await openDialog(user);
        await replaceText(user, nameField(dialog), 'Álvaro');
        // Another examiner deleted it; the screen learns it from a list read while the PUT goes.
        db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
        const put = holdRename();
        await user.click(saveButton(dialog));
        await waitFor(() => {
          expect(saveButton(dialog)).toBeDisabled();
        });
        windowRefocus();
        await waitFor(() => {
          expect(profileSelect()).toHaveValue('main');
        });
        // Not on the title behind the dialog: the dialog gives the focus back when it closes.
        expect(screen.getByRole('heading', { level: 1, name: 'Requisitos' })).not.toHaveFocus();

        put.release();
        await within(dialog).findByText(NOT_FOUND);
        await waitFor(() => {
          expect(closeButton(dialog)).toHaveFocus();
        });
        await user.click(closeButton(dialog));
        await dialogGone();
        expect(profileSelect()).toHaveFocus();
      } finally {
        stop();
      }
    });
  });

  describe('on the phone (390 px)', () => {
    it('rn017 "Renomear" beside "Novo perfil" and the reason of the limit; the dialog takes the whole screen', async () => {
      setViewportWidth(390);
      const { user } = await renderApp({ route: '/requisitos', signedInAs: 'examiner' });
      await screen.findByRole('list', { name: 'Requisitos' });
      await screen.findByRole('button', { name: 'Novo perfil' });
      await choose(user, 'Perfil do Sensei');
      expect(renameButton()).toBeEnabled();
      expect(newProfileButton()).toBeDisabled();
      expect(screen.getByText(LIMIT)).toBeInTheDocument();

      const dialog = await openDialog(user);
      expect(dialog).toHaveAttribute('data-full-screen', 'true');
      await replaceText(user, nameField(dialog), 'Álvaro');
      await user.click(saveButton(dialog));
      await dialogGone();
      expect(profileSelect()).toHaveValue(SENSEI);
      expect(profileOptions()).toEqual(['Principal', 'Álvaro', 'Perfil de verão (copiando)']);
      expect(screen.getByText(renamedNotice('Álvaro'))).toBeInTheDocument();
      expect(renameButton()).toHaveFocus();
    });
  });
});
