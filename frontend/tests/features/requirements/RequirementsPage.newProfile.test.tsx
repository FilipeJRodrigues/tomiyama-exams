/**
 * "Novo perfil" on the requirements screen (§ 6.5, § 3.2.1, RN017, #144, step 4b): any examiner
 * (the admin master too) creates a profile as a whole copy of a ready profile (default: the main
 * one); the screen then shows it copying ("Copiando…", read only, read again every 5 s), with a
 * notice and the focus on the select. Every refusal of the API shows its message in the dialog;
 * with 3 profiles the button is not offered, with the API's message beside it. A 404 of the new
 * profile right after its creation is passing (read again a few times) before it counts as gone.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../../src/api/queries';
import type { RequirementProfile } from '../../../src/api/types';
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
import { holdRetryWaits, retryWaits } from '../../retryWaits';
import { setViewportWidth } from '../../viewport';
import { REQUIREMENTS_URL, beltFilter, openRequirements, replaceText } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const LIMIT = 'Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro.';
const NAME_TAKEN = 'Já existe um perfil de requisitos com este nome';
const NOT_FOUND = 'Perfil de requisitos não encontrado';
const COPYING_LOCK = 'Somente leitura até o fim da cópia.';
const MAIN_LOCK = 'Somente leitura: só o administrador master altera o perfil principal.';
const NEW_NAME = 'Perfil de inverno';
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

/** The profile the API created with this name, once it did. */
function createdId(name = NEW_NAME): string | undefined {
  return db.requirementProfiles.find((profile) => profile.name === name)?.id;
}

/** Only the ready "Perfil do Sensei" besides the main one: room for one more profile. */
function withRoom() {
  db.requirementProfiles = db.requirementProfiles.filter(
    (profile) => profile.id !== MOCK_PROFILE_IDS.copying,
  );
  db.requirements = db.requirements.filter((item) => item.profile_id !== MOCK_PROFILE_IDS.copying);
}

function newProfileButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Novo perfil' });
}

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: 'Requisitos' });
}

/** Opens the screen and waits for the profiles ("Novo perfil" comes with them). */
async function openScreen(role: 'master' | 'examiner' = 'examiner') {
  const result = await openRequirements(role);
  await screen.findByRole('button', { name: 'Novo perfil' });
  return result;
}

async function openDialog(user: UserEvent): Promise<HTMLElement> {
  await user.click(newProfileButton());
  return screen.findByRole('dialog', { name: 'Novo perfil' });
}

function nameField(dialog: HTMLElement): HTMLInputElement {
  return within(dialog).getByRole('textbox', { name: /^Nome/ });
}

function sourceSelect(dialog: HTMLElement): HTMLSelectElement {
  return within(dialog).getByRole('combobox', { name: /^Perfil de origem/ });
}

function sourceOptions(dialog: HTMLElement): (string | null)[] {
  return within(sourceSelect(dialog))
    .getAllByRole('option')
    .map((option) => option.textContent);
}

function createButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Criar perfil' });
}

async function dialogGone() {
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
}

interface ProfileWrite {
  url: string;
  body: unknown;
}

/** Records every `POST /requirement-profiles` and lets the mock answer. */
function recordCreations(): ProfileWrite[] {
  const writes: ProfileWrite[] = [];
  server.use(
    http.post(PROFILES_URL, async ({ request }) => {
      const text = await request.clone().text();
      writes.push({ url: request.url, body: text ? (JSON.parse(text) as unknown) : null });
      return undefined;
    }),
  );
  return writes;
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

/** Holds the `POST /requirement-profiles` until `release()`; the mock answers then. */
function holdCreation() {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const control = { count: 0, release: open };
  server.use(
    http.post(PROFILES_URL, async () => {
      control.count += 1;
      await gate;
      return undefined;
    }),
  );
  return control;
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
 * did a moment ago, `profileClock`), moved only by `passTime`. jsdom runs the animation frames on
 * `setInterval`, and Mantine opens and closes its dialogs in a frame: while the clock is held, the
 * frames run on `setTimeout` (not held), so the dialogs work as usual.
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

/** Creates "Perfil de inverno" from the main profile and waits for the dialog to close. */
async function createNewProfile(user: UserEvent, name = NEW_NAME) {
  const dialog = await openDialog(user);
  await replaceText(user, nameField(dialog), name);
  await user.click(createButton(dialog));
  await dialogGone();
}

describe('"Novo perfil" (§ 6.5, #144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('the dialog', () => {
    it('rn017 any examiner opens it: the name first, then the source, the main profile by default and only the ready ones', async () => {
      withRoom();
      const { user } = await openScreen('examiner');
      expect(newProfileButton()).toBeEnabled();
      expect(screen.queryByText(LIMIT)).not.toBeInTheDocument();

      const dialog = await openDialog(user);
      await waitFor(() => {
        expect(nameField(dialog)).toHaveFocus();
      });
      expect(nameField(dialog)).toHaveValue('');
      expect(nameField(dialog)).toBeRequired();
      expect(nameField(dialog)).toHaveAccessibleDescription(
        'Até 60 caracteres, sem repetir o nome de outro perfil.',
      );
      expect(sourceSelect(dialog)).toHaveValue('main');
      expect(sourceSelect(dialog)).toHaveAccessibleDescription(
        'O novo perfil começa com uma cópia de todos os itens deste perfil.',
      );
      expect(sourceOptions(dialog)).toEqual(['Principal', 'Perfil do Sensei']);
      expect(within(dialog).getByRole('form', { name: 'Novo perfil' })).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeEnabled();
      expect(createButton(dialog)).toBeEnabled();
    });

    it('rn017 a profile copying (or being deleted) is not offered as the source', async () => {
      db.requirementProfiles = db.requirementProfiles.filter(
        (profile) => profile.id !== MOCK_PROFILE_IDS.ready,
      );
      const { user } = await openScreen('examiner');
      const dialog = await openDialog(user);
      expect(sourceOptions(dialog)).toEqual(['Principal']);
    });

    it('Esc and "Cancelar" close it without sending; the focus goes back to "Novo perfil"', async () => {
      withRoom();
      const writes = recordCreations();
      const { user } = await openScreen('examiner');
      let dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), NEW_NAME);
      await user.keyboard('{Escape}');
      await dialogGone();
      expect(newProfileButton()).toHaveFocus();

      dialog = await openDialog(user);
      // A new opening starts blank.
      expect(nameField(dialog)).toHaveValue('');
      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      await dialogGone();
      expect(newProfileButton()).toHaveFocus();
      expect(writes).toEqual([]);
    });

    it('checks the name before sending: required, up to 60 characters; the focus goes to it', async () => {
      withRoom();
      const writes = recordCreations();
      const { user } = await openScreen('examiner');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), '   ');
      await user.click(createButton(dialog));
      expect(await within(dialog).findByText('Informe o nome.')).toBeInTheDocument();
      expect(nameField(dialog)).toHaveFocus();
      expect(nameField(dialog)).toBeInvalid();

      await replaceText(user, nameField(dialog), 'a'.repeat(61));
      expect(within(dialog).queryByText('Informe o nome.')).not.toBeInTheDocument();
      await user.click(createButton(dialog));
      expect(await within(dialog).findByText('Use no máximo 60 caracteres.')).toBeInTheDocument();
      expect(nameField(dialog)).toHaveFocus();
      expect(writes).toEqual([]);
    });
  });

  describe('creating', () => {
    it('rn017 from the main profile: the POST, then the new profile copying on the screen, with the notice and the focus on the select', async () => {
      withRoom();
      holdClock();
      const writes = recordCreations();
      const { user } = await openScreen('examiner');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), `  ${NEW_NAME}  `);
      await user.click(createButton(dialog));
      await dialogGone();

      expect(writes).toEqual([
        { url: PROFILES_URL, body: { name: NEW_NAME, source_profile_id: 'main' } },
      ]);
      const id = createdId();
      expect(id).toBeDefined();
      expect(profileSelect()).toHaveValue(id);
      // Where the API lists it: the main one first, then by name.
      expect(profileOptions()).toEqual(['Principal', `${NEW_NAME} (copiando)`, 'Perfil do Sensei']);
      expect(within(profileState()).getByText('Copiando…')).toBeInTheDocument();
      expect(within(profileState()).getByText(COPYING_LOCK)).toBeInTheDocument();
      const notice = screen.getByText(`Perfil “${NEW_NAME}” criado.`);
      expect(notice.closest('[role="status"]')).not.toBeNull();
      expect(profileSelect()).toHaveFocus();
      expect(profileSelect()).toHaveAccessibleDescription(`Copiando… ${COPYING_LOCK}`);
      // Read only while it copies; nothing copied yet in the belt.
      expect(
        await screen.findByText('Nenhum item copiado nesta faixa até agora.'),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
      // 3 profiles now: "Novo perfil" is not offered any more, with the reason.
      expect(newProfileButton()).toBeDisabled();
      expect(screen.getByText(LIMIT)).toBeInTheDocument();

      // Read again every 5 s while it copies.
      passTime(PROFILE_REREAD_MS);
      expect(
        await within(profileState()).findByText(`Copiando… (8 de ${String(TOTAL)})`),
      ).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('rn017 the master creates from another ready profile, chosen as the source', async () => {
      withRoom();
      const writes = recordCreations();
      const { user } = await openScreen('master');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'Cópia do Sensei');
      await user.selectOptions(sourceSelect(dialog), 'Perfil do Sensei');
      await user.click(createButton(dialog));
      await dialogGone();
      expect(writes.map((write) => write.body)).toEqual([
        { name: 'Cópia do Sensei', source_profile_id: MOCK_PROFILE_IDS.ready },
      ]);
      const id = createdId('Cópia do Sensei');
      expect(stored(id ?? '').source_profile_id).toBe(MOCK_PROFILE_IDS.ready);
      expect(profileSelect()).toHaveValue(id);
      expect(screen.getByText('Perfil “Cópia do Sensei” criado.')).toBeInTheDocument();
    });

    it('rn017 a 202 with the copy already stalled (its start failed): "Cópia parada" and "Retomar cópia" at once, no reread', async () => {
      withRoom();
      holdClock();
      const rereads = { count: 0 };
      server.use(
        http.post(PROFILES_URL, async ({ request }) => {
          const body = (await request.json()) as { name: string };
          const created: RequirementProfile = {
            ...stored(MOCK_PROFILE_IDS.ready),
            id: 'perfil-parado',
            name: body.name,
            status: 'COPYING',
            copy_updated_at: null,
            copied_items: null,
            total_items: null,
            copy_stalled: true,
          };
          db.requirementProfiles.push({ ...created });
          return HttpResponse.json(created, { status: 202 });
        }),
        http.get(`${PROFILES_URL}/:id`, () => {
          rereads.count += 1;
          return undefined;
        }),
      );
      const { user } = await openScreen('examiner');
      await createNewProfile(user);

      expect(profileSelect()).toHaveValue('perfil-parado');
      expect(profileOptions()).toContain(`${NEW_NAME} (cópia parada)`);
      expect(within(profileState()).getByText('Cópia parada')).toBeInTheDocument();
      // The button beside the seal, outside the select's description (it keeps its role).
      const resume = screen.getByRole('button', { name: 'Retomar cópia' });
      expect(resume).toBeEnabled();
      expect(profileState()).not.toContainElement(resume);
      expect(screen.getByText(`Perfil “${NEW_NAME}” criado.`)).toBeInTheDocument();
      expect(profileSelect()).toHaveFocus();
      // A stalled copy does not move on its own: it is not read again.
      passTime(PROFILE_REREAD_MS * 3);
      expect(rereads.count).toBe(0);
    });

    it('sends one POST for a double click and for Enter while it is on its way; nothing closes it meanwhile', async () => {
      withRoom();
      const creation = holdCreation();
      const { user } = await openScreen('examiner');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), NEW_NAME);
      await user.dblClick(createButton(dialog));
      await waitFor(() => {
        expect(creation.count).toBe(1);
      });
      await user.click(nameField(dialog));
      await user.keyboard('{Enter}');
      await user.keyboard('{Escape}');
      expect(screen.getByRole('dialog', { name: 'Novo perfil' })).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toBeDisabled();
      expect(within(dialog).getByRole('button', { name: 'Fechar' })).toBeDisabled();

      creation.release();
      await dialogGone();
      expect(creation.count).toBe(1);
      expect(db.requirementProfiles.filter((profile) => profile.name === NEW_NAME)).toHaveLength(1);
    });

    it('no second POST while the dialog fades out after the 202 (Enter in the name field)', async () => {
      withRoom();
      const creation = holdCreation();
      const { user } = await openScreen('examiner');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), NEW_NAME);
      await user.keyboard('{Enter}');
      await waitFor(() => {
        expect(creation.count).toBe(1);
      });
      const exit = holdExitTransitions();
      creation.release();
      expect(await screen.findByText(`Perfil “${NEW_NAME}” criado.`)).toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: 'Novo perfil' })).toBeInTheDocument();

      await user.click(nameField(dialog));
      await user.keyboard('{Enter}');
      exit.release();
      await dialogGone();
      expect(creation.count).toBe(1);
      expect(profileSelect()).toHaveFocus();
    });
  });

  describe('the limit of 3 profiles', () => {
    it('rn017 with 3 profiles, "Novo perfil" is disabled with the API message beside it, read as its description', async () => {
      const { user } = await openScreen('examiner');
      await waitFor(() => {
        expect(profileOptions()).toHaveLength(3);
      });
      expect(newProfileButton()).toBeDisabled();
      expect(screen.getByText(LIMIT)).toBeInTheDocument();
      expect(newProfileButton()).toHaveAccessibleDescription(LIMIT);
      // Out of the Tab order: from the select to the belt filter.
      act(() => {
        profileSelect().focus();
      });
      await user.tab();
      expect(beltFilter()).toHaveFocus();
    });

    it('rn017 a stale list (3 profiles on the server): the 409 in the dialog; the profiles reload and closing leaves the focus on the select', async () => {
      withRoom();
      const lists = countProfileLists();
      const { user } = await openScreen('examiner');
      const before = lists.count;
      const dialog = await openDialog(user);
      // Another examiner creates a profile meanwhile.
      db.requirementProfiles.push({
        ...stored(MOCK_PROFILE_IDS.ready),
        id: 'outro-perfil',
        name: 'Perfil da tarde',
        status: 'COPYING',
      });
      await replaceText(user, nameField(dialog), NEW_NAME);
      await user.click(createButton(dialog));
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível criar o perfil');
      expect(alert).toHaveTextContent(LIMIT);
      expect(screen.getByRole('dialog', { name: 'Novo perfil' })).toBeInTheDocument();
      await waitFor(() => {
        expect(lists.count).toBeGreaterThan(before);
      });
      await waitFor(() => {
        expect(newProfileButton()).toBeDisabled();
      });

      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      await dialogGone();
      expect(profileSelect()).toHaveFocus();
      expect(screen.getByText(LIMIT)).toBeInTheDocument();
    });
  });

  describe('refusals of the API, in the dialog', () => {
    it('rn017 a name already used, without case and accents: the message, and the dialog stays for a new try', async () => {
      withRoom();
      const { user } = await openScreen('examiner');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), 'perfil do senséi');
      await user.click(createButton(dialog));
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível criar o perfil');
      expect(alert).toHaveTextContent(NAME_TAKEN);
      expect(within(dialog).getByRole('form', { name: 'Novo perfil' })).toHaveAccessibleDescription(
        `Não foi possível criar o perfil ${NAME_TAKEN}`,
      );

      await replaceText(user, nameField(dialog), NEW_NAME);
      await user.click(createButton(dialog));
      await dialogGone();
      expect(profileSelect()).toHaveValue(createdId());
    });

    it.each([
      {
        case: 'not found',
        change: () => {
          db.requirementProfiles = db.requirementProfiles.filter(
            (profile) => profile.id !== MOCK_PROFILE_IDS.ready,
          );
        },
        message: 'Perfil de origem não encontrado',
        option: 'Perfil do Sensei',
      },
      {
        case: 'being deleted',
        change: () => {
          stored(MOCK_PROFILE_IDS.ready).status = 'DELETING';
        },
        message: 'O perfil de origem está sendo excluído. Escolha outro perfil.',
        option: 'Perfil do Sensei (excluindo)',
      },
    ])(
      'rn017 the source $case meanwhile: the message; the profiles reload, the choice stays until another is made',
      async ({ change, message, option }) => {
        withRoom();
        const { user } = await openScreen('examiner');
        const dialog = await openDialog(user);
        await replaceText(user, nameField(dialog), NEW_NAME);
        await user.selectOptions(sourceSelect(dialog), 'Perfil do Sensei');
        change();
        await user.click(createButton(dialog));
        expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
        // The source chosen stays chosen, with its state as the reloaded list says.
        await waitFor(() => {
          expect(sourceOptions(dialog)).toEqual(['Principal', option]);
        });
        expect(sourceSelect(dialog)).toHaveValue(MOCK_PROFILE_IDS.ready);

        await user.selectOptions(sourceSelect(dialog), 'Principal');
        expect(sourceOptions(dialog)).toEqual(['Principal']);
        await user.click(createButton(dialog));
        await dialogGone();
        expect(stored(createdId() ?? '').source_profile_id).toBe('main');
      },
    );

    it('rn017 the source still copying (409): the message as the API sends it', async () => {
      withRoom();
      const message = 'O perfil de origem ainda está sendo copiado. Aguarde o fim da cópia.';
      server.use(
        http.post(PROFILES_URL, () => HttpResponse.json({ message }, { status: 409 }), {
          once: true,
        }),
      );
      const { user } = await openScreen('examiner');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), NEW_NAME);
      await user.selectOptions(sourceSelect(dialog), 'Perfil do Sensei');
      await user.click(createButton(dialog));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
      expect(sourceSelect(dialog)).toHaveValue(MOCK_PROFILE_IDS.ready);
    });

    it('a 400 of the API, a 503 and a 403 show their message; a new try may go', async () => {
      withRoom();
      const answers = [
        { status: 400, message: 'Nome: valor inválido' },
        { status: 503, message: 'Sistema ocupado no momento. Tente de novo em instantes.' },
        { status: 403, message: 'Esta área é dos examinadores' },
      ];
      server.use(
        http.post(PROFILES_URL, () => {
          const answer = answers.shift();
          return answer
            ? HttpResponse.json({ message: answer.message }, { status: answer.status })
            : undefined;
        }),
      );
      const { user } = await openScreen('examiner');
      const dialog = await openDialog(user);
      await replaceText(user, nameField(dialog), NEW_NAME);
      for (const [heading, message] of [
        ['Não foi possível criar o perfil', 'Nome: valor inválido'],
        [
          'Não foi possível criar o perfil',
          'Sistema ocupado no momento. Tente de novo em instantes.',
        ],
        ['Sem permissão', 'Esta área é dos examinadores'],
      ]) {
        await user.click(createButton(dialog));
        await waitFor(() => {
          expect(within(dialog).getByRole('alert')).toHaveTextContent(`${heading}${message}`);
        });
      }
      await user.click(createButton(dialog));
      await dialogGone();
      expect(createdId()).toBeDefined();
    });

    it('after a refusal, a focus lost while sending goes to the field the message is about', async () => {
      withRoom();
      const stop = emulateFocusFixup();
      try {
        const { user } = await openScreen('examiner');
        const dialog = await openDialog(user);
        await replaceText(user, nameField(dialog), 'Perfil do Sensei');
        // Each answer waits until the button is disabled (and the focus fell on the page).
        let creation = holdCreation();
        await user.click(createButton(dialog));
        await waitFor(() => {
          expect(createButton(dialog)).toBeDisabled();
        });
        expect(document.activeElement).toBe(document.body);
        creation.release();
        await within(dialog).findByText(NAME_TAKEN);
        await waitFor(() => {
          expect(nameField(dialog)).toHaveFocus();
        });

        await replaceText(user, nameField(dialog), NEW_NAME);
        await user.selectOptions(sourceSelect(dialog), 'Perfil do Sensei');
        stored(MOCK_PROFILE_IDS.ready).status = 'DELETING';
        creation = holdCreation();
        await user.click(createButton(dialog));
        await waitFor(() => {
          expect(createButton(dialog)).toBeDisabled();
        });
        creation.release();
        await within(dialog).findByText(
          'O perfil de origem está sendo excluído. Escolha outro perfil.',
        );
        await waitFor(() => {
          expect(sourceSelect(dialog)).toHaveFocus();
        });
      } finally {
        stop();
      }
    });
  });

  describe('a 404 of the new profile right after its creation (#144)', () => {
    /** Answers 404 to the first `times` lists of the new profile's items; counts every list. */
    function newProfileItems404(times: number, gone = false) {
      const calls = { count: 0 };
      let left = times;
      let id: string | undefined;
      server.use(
        http.get(REQUIREMENTS_URL, ({ request }) => {
          const asked = new URL(request.url).searchParams.get('profile_id');
          id ??= createdId();
          if (id === undefined || asked !== id) return undefined;
          calls.count += 1;
          // A real deletion: the profile leaves the API too.
          if (gone) db.requirementProfiles = db.requirementProfiles.filter((p) => p.id !== id);
          if (left <= 0) return undefined;
          left -= 1;
          return HttpResponse.json({ message: NOT_FOUND }, { status: 404 });
        }),
      );
      return calls;
    }

    it('is passing: the list is read again 1 s later, a few times, and the screen stays on the new profile', async () => {
      withRoom();
      const waits = holdRetryWaits();
      const calls = newProfileItems404(2);
      const { user } = await openScreen('examiner');
      await createNewProfile(user);

      await waitFor(() => {
        expect(waits).toHaveLength(1);
      });
      expect(calls.count).toBe(1);
      expect(waits[0]?.ms).toBe(1000);
      expect(screen.getByText('Carregando requisitos…')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      act(() => {
        waits[0]?.release();
      });
      await waitFor(() => {
        expect(waits).toHaveLength(2);
      });
      act(() => {
        waits[1]?.release();
      });
      expect(
        await screen.findByText('Nenhum item copiado nesta faixa até agora.'),
      ).toBeInTheDocument();
      expect(calls.count).toBe(3);
      expect(profileSelect()).toHaveValue(createdId());
      expect(profileOptions()).toContain(`${NEW_NAME} (copiando)`);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('rn017 one that persists: after 5 new reads the profile counts as gone, back to the main one with the message', async () => {
      withRoom();
      const calls = newProfileItems404(99, true);
      const { user } = await openScreen('examiner');
      await createNewProfile(user);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(NOT_FOUND);
      expect(alert).toHaveTextContent(
        'O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.',
      );
      expect(calls.count).toBe(6);
      expect(retryWaits.map((wait) => wait.ms)).toEqual([1000, 1000, 1000, 1000, 1000]);
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      await waitFor(() => {
        expect(profileOptions()).toEqual(['Principal', 'Perfil do Sensei']);
      });
    });

    it('a profile the session did not create a moment ago: its 404 counts at once', async () => {
      const calls = { count: 0 };
      server.use(
        http.get(REQUIREMENTS_URL, ({ request }) => {
          if (new URL(request.url).searchParams.get('profile_id') !== MOCK_PROFILE_IDS.ready) {
            return undefined;
          }
          calls.count += 1;
          return HttpResponse.json({ message: NOT_FOUND }, { status: 404 });
        }),
      );
      const { user } = await openScreen('examiner');
      await user.selectOptions(profileSelect(), 'Perfil do Sensei');
      expect(await screen.findByRole('alert')).toHaveTextContent(NOT_FOUND);
      expect(calls.count).toBe(1);
      expect(retryWaits).toEqual([]);
    });

    it('the reread of the new profile: a passing 404 is read again, and the progress comes', async () => {
      withRoom();
      holdClock();
      let left = 1;
      server.use(
        http.get(`${PROFILES_URL}/:id`, ({ params }) => {
          if (params.id !== createdId() || left <= 0) return undefined;
          left -= 1;
          return HttpResponse.json({ message: NOT_FOUND }, { status: 404 });
        }),
      );
      const { user } = await openScreen('examiner');
      await createNewProfile(user);
      await within(profileState()).findByText('Copiando…');

      passTime(PROFILE_REREAD_MS);
      expect(
        await within(profileState()).findByText(`Copiando… (8 de ${String(TOTAL)})`),
      ).toBeInTheDocument();
      expect(retryWaits.map((wait) => wait.ms)).toEqual([1000]);
      expect(profileSelect()).toHaveValue(createdId());
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('a list of profiles read before the creation, landing after it, does not take the new profile away', async () => {
      withRoom();
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let hold = false;
      server.use(
        http.get(PROFILES_URL, async () => {
          if (!hold) return undefined;
          // As the server read it before the creation.
          const before = HttpResponse.json([
            { ...stored(MOCK_PROFILE_IDS.ready), id: 'main', name: 'Principal', is_main: true },
            { ...stored(MOCK_PROFILE_IDS.ready) },
          ]);
          await gate;
          return before;
        }),
      );
      const { user } = await openScreen('examiner');
      hold = true;
      windowRefocus();
      await createNewProfile(user);
      const id = createdId();
      expect(profileSelect()).toHaveValue(id);

      open();
      await act(async () => {
        await Promise.resolve();
      });
      expect(profileSelect()).toHaveValue(id);
      expect(profileOptions()).toContain(`${NEW_NAME} (copiando)`);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('on the phone (390 px)', () => {
    it('rn017 the dialog takes the whole screen; the button and the reason of the limit stay', async () => {
      setViewportWidth(390);
      const { user } = await renderApp({ route: '/requisitos', signedInAs: 'examiner' });
      await screen.findByRole('list', { name: 'Requisitos' });
      await waitFor(() => {
        expect(newProfileButton()).toBeDisabled();
      });
      expect(screen.getByText(LIMIT)).toBeInTheDocument();

      db.requirementProfiles = db.requirementProfiles.filter(
        (profile) => profile.id !== MOCK_PROFILE_IDS.copying,
      );
      windowRefocus();
      await waitFor(() => {
        expect(newProfileButton()).toBeEnabled();
      });
      const dialog = await openDialog(user);
      expect(dialog).toHaveAttribute('data-full-screen', 'true');
      await replaceText(user, nameField(dialog), NEW_NAME);
      await user.click(createButton(dialog));
      await dialogGone();
      expect(profileSelect()).toHaveValue(createdId());
      expect(profileSelect()).toHaveFocus();
      expect(title()).toBeInTheDocument();
    });
  });
});
