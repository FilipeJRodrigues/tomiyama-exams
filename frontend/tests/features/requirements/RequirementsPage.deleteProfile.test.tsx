/**
 * "Excluir" on the requirements screen (§ 6.5, § 3.2.1, RN017, #144, step 4c-2): any examiner (the
 * admin master too) deletes the profile shown when it is not the main one, ready or with its copy
 * stalled, after a confirmation. On the 202 the profile stays shown, "Excluindo…", read only and
 * read again every 5 s; at its 404 it leaves the list and the screen goes back to the main one,
 * with the notice that it was deleted (a success: this session asked for it). A 202 already
 * stalled shows "Exclusão parada" with "Retomar exclusão", which repeats the `DELETE`. Refusals in
 * the dialog: an event uses the profile (the message of RN017), a copy, the profile gone or the
 * main one, the message and only "Fechar"; anything else, the message and a new try. A read of the
 * profiles started before a 202 never takes the profile out of "Excluindo…".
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
  MOCK_DELETE_STEP,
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
import { beltFilter, openRequirements } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const LIMIT = 'Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro.';
const NOT_FOUND = 'Perfil de requisitos não encontrado';
const IN_USE = 'O perfil é usado por um evento e não pode ser excluído';
const COPY_IN_PROGRESS =
  'A cópia deste perfil está em andamento. Aguarde o fim da cópia para excluí-lo.';
const COPY_SOURCE =
  'O perfil está sendo copiado para outro perfil. Aguarde o fim da cópia, ou exclua o perfil em cópia, para excluí-lo.';
const MAIN_DELETE = 'O perfil principal não pode ser excluído';
const BUSY = 'Os perfis de requisitos estão sendo alterados por outra pessoa. Tente de novo.';
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
const NO_CONNECTION = 'Não foi possível falar com o servidor. Verifique a conexão e tente de novo.';
const FAILURE = 'Não foi possível excluir o perfil';
const RESUME_FAILURE = 'Não foi possível retomar a exclusão';
const DELETING_LOCK = 'Somente leitura: o perfil está sendo excluído.';
const MAIN_LOCK = 'Somente leitura: só o administrador master altera o perfil principal.';
const GONE = 'O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.';
const QUESTION =
  'Excluir o perfil “Perfil do Sensei”? Os requisitos dele serão apagados, e isso não pode ser desfeito.';
const STARTED = 'Exclusão do perfil “Perfil do Sensei” iniciada.';
/** The 202 already stalled: the deletion was asked for, but the API could not start it. */
const ASKED = 'Exclusão do perfil “Perfil do Sensei” pedida.';
const RESUMED = 'Exclusão do perfil “Perfil do Sensei” retomada.';
const DELETED = 'Perfil “Perfil do Sensei” excluído.';
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;
/** Reads of "Perfil do Sensei" until its deletion ends: each deletes a step, then the 404. */
const READS_TO_END = Math.ceil(mockRequirements.length / MOCK_DELETE_STEP) + 1;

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

/** "Excluir" of the profile (the row buttons are named "Excluir {item}"). */
function deleteButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Excluir' });
}

function queryDeleteButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Excluir' });
}

function renameButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Renomear' });
}

function newProfileButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Novo perfil' });
}

function resumeButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Retomar exclusão' });
}

function queryResumeButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Retomar exclusão' });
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

/** Chooses a profile in the select by its option. */
async function choose(user: UserEvent, option: string) {
  await waitFor(() => {
    expect(profileOptions()).toContain(option);
  });
  await user.selectOptions(profileSelect(), option);
  await waitFor(() => {
    expect(profileSelect().selectedOptions[0]?.textContent).toBe(option);
  });
}

async function openDialog(user: UserEvent): Promise<HTMLElement> {
  await user.click(deleteButton());
  return screen.findByRole('dialog', { name: 'Excluir perfil' });
}

function confirmButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Excluir perfil' });
}

function cancelButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Cancelar' });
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

/** Deletes the profile shown and waits for the dialog to close. */
async function deleteShown(user: UserEvent) {
  const dialog = await openDialog(user);
  await user.click(confirmButton(dialog));
  await dialogGone();
}

interface ProfileDelete {
  url: string;
  body: string;
}

/** Records every `DELETE /requirement-profiles/{id}` and lets the mock answer. */
function recordDeletes(): ProfileDelete[] {
  const deletes: ProfileDelete[] = [];
  server.use(
    http.delete(`${PROFILES_URL}/:id`, async ({ request }) => {
      deletes.push({ url: request.url, body: await request.clone().text() });
      return undefined;
    }),
  );
  return deletes;
}

/** Holds every `DELETE /requirement-profiles/{id}` until `release()`; the mock answers then. */
function holdDelete() {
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
    http.delete(`${PROFILES_URL}/:id`, async () => {
      control.count += 1;
      await gate;
      return undefined;
    }),
  );
  return control;
}

/** Answers the next `DELETE`s with these errors, in order; then the mock answers. */
function refuseDeletes(...answers: (() => Response)[]) {
  server.use(
    http.delete(`${PROFILES_URL}/:id`, () => {
      const answer = answers.shift();
      return answer ? answer() : undefined;
    }),
  );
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

/** Counts every `GET /requirement-profiles/{id}` of one profile (its reread). */
function countRereads(id: string): { count: number } {
  const reads = { count: 0 };
  server.use(
    http.get(`${PROFILES_URL}/:id`, ({ params }) => {
      if (params.id === id) reads.count += 1;
      return undefined;
    }),
  );
  return reads;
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

/** The focus on the page itself (a click on an empty spot of it). */
function blurAll() {
  act(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  expect(document.activeElement).toBe(document.body);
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

/**
 * Checks again on the real clock until `check` passes (up to ~5 s). `waitFor` checks again on
 * `setInterval`, which `holdClock` holds, or on a change of the page: a read that changes
 * nothing on the screen gives it none.
 */
async function until(check: () => void) {
  for (let tries = 0; ; tries += 1) {
    try {
      check();
      return;
    } catch (error) {
      if (tries >= 250) throw error;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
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

/**
 * Moves the clock one interval at a time, `times` times, each reread landing before the next
 * (a tick while one is on its way is not a new read).
 */
async function rereadTimes(reads: { count: number }, times: number) {
  const start = reads.count;
  for (let read = 1; read <= times; read += 1) {
    passTime(PROFILE_REREAD_MS);
    await until(() => {
      expect(reads.count).toBe(start + read);
    });
  }
}

/** "Perfil do Sensei" as stored, being deleted: going on, or stalled (no sign of life). */
function senseiDeleting(stalled: boolean) {
  Object.assign(stored(SENSEI), {
    status: 'DELETING',
    delete_updated_at: stalled ? null : '2026-12-11T12:00:00+00:00',
    delete_stalled: stalled,
  });
}

describe('"Excluir" a requirement profile (§ 6.5, #144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('the button', () => {
    it.each(['examiner', 'master'] as const)(
      'rn017 is not offered for the main profile (%s)',
      async (role) => {
        await openScreen(role);
        expect(profileSelect()).toHaveValue('main');
        expect(queryDeleteButton()).toBeNull();
      },
    );

    it('rn017 is offered for a ready profile, after "Renomear", as a danger that only opens the confirmation; the limit does not touch it', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const button = deleteButton();
      expect(button).toBeEnabled();
      // The light red of a button that only opens the confirmation (skill tomiyama-design).
      expect(button).toHaveAttribute('data-variant', 'light');
      expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      expect(button).not.toHaveAccessibleDescription();
      expect(newProfileButton()).toHaveAccessibleDescription(LIMIT);
      // [Novo perfil] [Renomear] [Excluir], on one row of buttons.
      const row = button.closest('[data-profile-actions]');
      expect(row).not.toBeNull();
      expect(
        Array.from(row?.querySelectorAll('button') ?? []).map((item) => item.textContent),
      ).toEqual(['Novo perfil', 'Renomear', 'Excluir']);
    });

    it('the reason of the limit is on a line of its own, under the buttons, and still describes "Novo perfil"', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const reason = screen.getByText(LIMIT);
      const row = deleteButton().closest('[data-profile-actions]');
      if (!row) throw new Error('sem a linha dos botões');
      const line = reason.closest('[data-profile-limit]');
      expect(line).not.toBeNull();
      // Not among the buttons: after their row, a sibling of it.
      expect(row).not.toContainElement(reason);
      expect(line?.parentElement).toBe(row.parentElement);
      expect(row.compareDocumentPosition(reason) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(newProfileButton().getAttribute('aria-describedby')).toBe(reason.id);
      // The icon is decorative: the sentence says why.
      expect(line?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    });

    it('rn017 is offered when the copy is stalled (to free its place), beside "Retomar cópia"; not while the copy goes on', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(/^Copiando…/);
      expect(queryDeleteButton()).toBeNull();
      expect(renameButton()).toBeEnabled();

      stored(SUMMER).copy_stalled = true;
      windowRefocus();
      await within(profileState()).findByText('Cópia parada');
      expect(screen.getByRole('button', { name: 'Retomar cópia' })).toBeEnabled();
      expect(deleteButton()).toBeEnabled();
    });

    it.each([
      { case: 'going on', stalled: false, option: 'Perfil do Sensei (excluindo)' },
      { case: 'stalled', stalled: true, option: 'Perfil do Sensei (exclusão parada)' },
    ])(
      'rn017 is not offered for a profile being deleted (the deletion $case)',
      async ({ stalled, option }) => {
        senseiDeleting(stalled);
        const { user } = await openScreen('examiner');
        await choose(user, option);
        expect(queryDeleteButton()).toBeNull();
        expect(screen.queryByRole('button', { name: 'Renomear' })).toBeNull();
        expect(newProfileButton()).toBeDisabled();
      },
    );

    it('the keyboard alone: Tab from the select to "Renomear", then "Excluir"; Enter opens; Tab to "Excluir perfil", Enter deletes', async () => {
      const deletes = recordDeletes();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      act(() => {
        profileSelect().focus();
      });
      // "Novo perfil" is disabled (3 profiles): out of the Tab order.
      await user.tab();
      expect(renameButton()).toHaveFocus();
      await user.tab();
      expect(deleteButton()).toHaveFocus();
      await user.keyboard('{Enter}');
      const dialog = await screen.findByRole('dialog', { name: 'Excluir perfil' });
      await waitFor(() => {
        expect(cancelButton(dialog)).toHaveFocus();
      });
      await user.tab();
      expect(confirmButton(dialog)).toHaveFocus();
      await user.keyboard('{Enter}');
      await dialogGone();
      expect(deletes).toHaveLength(1);
      expect(await within(profileState()).findByText('Excluindo…')).toBeInTheDocument();
      // "Excluir" went away: the focus is on the select, which says the state.
      expect(profileSelect()).toHaveFocus();
      // Then the belt filter: no "Renomear" nor "Excluir" for a profile being deleted.
      await user.tab();
      expect(beltFilter()).toHaveFocus();
    });
  });

  describe('the dialog', () => {
    it('opens with the question and the focus on "Cancelar"; Esc, "Cancelar" and the X close it without sending, the focus back on "Excluir"', async () => {
      const deletes = recordDeletes();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      let dialog = await openDialog(user);
      await waitFor(() => {
        expect(cancelButton(dialog)).toHaveFocus();
      });
      expect(within(dialog).getByText(QUESTION)).toBeInTheDocument();
      expect(confirmButton(dialog)).toBeEnabled();
      expect(within(dialog).queryByRole('alert')).toBeNull();

      await user.keyboard('{Escape}');
      await dialogGone();
      expect(deleteButton()).toHaveFocus();

      dialog = await openDialog(user);
      await user.click(cancelButton(dialog));
      await dialogGone();
      expect(deleteButton()).toHaveFocus();

      dialog = await openDialog(user);
      await user.click(within(dialog).getByRole('button', { name: 'Fechar' }));
      await dialogGone();
      expect(deleteButton()).toHaveFocus();
      expect(deletes).toEqual([]);
      expect(stored(SENSEI).status).toBe('READY');
    });

    it('sends one DELETE for a double click and for Enter while it is on its way; nothing closes the dialog meanwhile', async () => {
      const request = holdDelete();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await user.dblClick(confirmButton(dialog));
      await waitFor(() => {
        expect(request.count).toBe(1);
      });
      act(() => {
        confirmButton(dialog).focus();
      });
      await user.keyboard('{Enter}');
      await user.keyboard('{Escape}');
      expect(screen.getByRole('dialog', { name: 'Excluir perfil' })).toBeInTheDocument();
      expect(cancelButton(dialog)).toBeDisabled();
      expect(within(dialog).getByRole('button', { name: 'Fechar' })).toBeDisabled();

      request.release();
      await dialogGone();
      expect(request.count).toBe(1);
      expect(stored(SENSEI).status).toBe('DELETING');
    });

    it('no second DELETE while the dialog fades out after the 202', async () => {
      const request = holdDelete();
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await user.click(confirmButton(dialog));
      await waitFor(() => {
        expect(request.count).toBe(1);
      });
      const exit = holdExitTransitions();
      request.release();
      expect(await screen.findByText(STARTED)).toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: 'Excluir perfil' })).toBeInTheDocument();

      await user.click(confirmButton(dialog));
      exit.release();
      await dialogGone();
      expect(request.count).toBe(1);
      expect(profileSelect()).toHaveFocus();
    });
  });

  describe('deleting', () => {
    it('rn017 the DELETE without a body; the profile stays chosen, "Excluindo…" and read only, with the notice; read again every 5 s until its 404, then the main profile with the notice that it was deleted', async () => {
      holdClock();
      const deletes = recordDeletes();
      const rereads = countRereads(SENSEI);
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      await deleteShown(user);

      expect(deletes).toEqual([{ url: `${PROFILES_URL}/${SENSEI}`, body: '' }]);
      expect(profileSelect()).toHaveValue(SENSEI);
      expect(profileOptions()).toEqual([
        'Principal',
        'Perfil de verão (copiando)',
        'Perfil do Sensei (excluindo)',
      ]);
      const state = profileState();
      expect(within(state).getByText('Excluindo…')).toBeVisible();
      expect(within(state).getByText(DELETING_LOCK)).toBeInTheDocument();
      expect(profileSelect()).toHaveAccessibleDescription(`Excluindo… ${DELETING_LOCK}`);
      const notice = screen.getByText(STARTED);
      expect(notice.closest('[role="status"]')).not.toBeNull();
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).toBeNull();
      expect(queryDeleteButton()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Renomear' })).toBeNull();
      expect(queryResumeButton()).toBeNull();
      // Still 3 profiles: a profile being deleted holds its place.
      expect(newProfileButton()).toBeDisabled();
      // "Excluir" went away with the dialog: the focus is on the select.
      expect(profileSelect()).toHaveFocus();
      expect(screen.queryByRole('alert')).toBeNull();

      // Read again every 5 s while the deletion goes on; the screen stays as it is meanwhile.
      for (let read = 1; read < READS_TO_END; read += 1) {
        passTime(PROFILE_REREAD_MS);
        await until(() => {
          expect(rereads.count).toBe(read);
        });
        expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
      }
      // A click on an empty spot of the page: the focus is lost when the profile leaves.
      blurAll();
      passTime(PROFILE_REREAD_MS);
      // The deletion ended: 404, and the screen goes back to the main profile.
      const deleted = await screen.findByText(DELETED);
      expect(deleted.closest('[role="status"]')).not.toBeNull();
      expect(rereads.count).toBe(READS_TO_END);
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      // A success, not the warning of a profile deleted by someone else.
      expect(screen.queryByText(GONE)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText(STARTED)).toBeNull();
      expect(profileOptions()).toEqual(['Principal', 'Perfil de verão (copiando)']);
      // 2 profiles: "Novo perfil" again, without the reason of the limit.
      await until(() => {
        expect(newProfileButton()).toBeEnabled();
      });
      expect(screen.queryByText(LIMIT)).toBeNull();
      // The focus, lost, goes to the select, which says the profile shown now.
      expect(profileSelect()).toHaveFocus();
      // No more rereads.
      passTime(PROFILE_REREAD_MS * 3);
      expect(rereads.count).toBe(READS_TO_END);
    });

    it('rn017 the master deletes a profile with its copy stalled: the place is free for "Novo perfil" once it is gone', async () => {
      holdClock();
      stored(SUMMER).copy_stalled = true;
      const rereads = countRereads(SUMMER);
      const { user } = await openScreen('master');
      await choose(user, 'Perfil de verão (cópia parada)');
      await deleteShown(user);
      expect(
        screen.getByText('Exclusão do perfil “Perfil de verão” iniciada.'),
      ).toBeInTheDocument();
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retomar cópia' })).toBeNull();
      expect(profileOptions()).toContain('Perfil de verão (excluindo)');
      // 8 items copied: one read deletes them, the next one is the 404.
      await rereadTimes(rereads, 2);
      expect(await screen.findByText('Perfil “Perfil de verão” excluído.')).toBeInTheDocument();
      expect(profileOptions()).toEqual(['Principal', 'Perfil do Sensei']);
      await until(() => {
        expect(newProfileButton()).toBeEnabled();
      });
    });

    it('rn017 a 202 already stalled (its start failed): "Exclusão parada" and "Retomar exclusão" at once, no reread', async () => {
      holdClock();
      db.stallNextDeletion = true;
      const rereads = countRereads(SENSEI);
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      await deleteShown(user);
      // Asked for, not started: the API could not start it.
      expect(screen.getByText(ASKED)).toBeInTheDocument();
      expect(screen.queryByText(STARTED)).toBeNull();
      expect(within(profileState()).getByText('Exclusão parada')).toBeInTheDocument();
      expect(profileOptions()).toContain('Perfil do Sensei (exclusão parada)');
      expect(resumeButton()).toBeEnabled();
      // "Excluir" went away: the focus is on the select; the next Tab stop is "Retomar exclusão".
      expect(profileSelect()).toHaveFocus();
      passTime(PROFILE_REREAD_MS * 3);
      expect(rereads.count).toBe(0);
    });
  });

  describe('"Retomar exclusão"', () => {
    beforeEach(() => {
      senseiDeleting(true);
    });

    async function chooseStalled(user: UserEvent) {
      await choose(user, 'Perfil do Sensei (exclusão parada)');
      await within(profileState()).findByText('Exclusão parada');
    }

    it('rn017 is beside the "Exclusão parada" seal, a button outside the description of the select; Tab from the select reaches it', async () => {
      const { user } = await openScreen('examiner');
      await chooseStalled(user);
      const button = resumeButton();
      const state = profileState();
      expect(button.tagName).toBe('BUTTON');
      expect(profileSelect()).toHaveAccessibleDescription(`Exclusão parada ${DELETING_LOCK}`);
      expect(profileSelect()).toHaveAccessibleName('Perfil de requisitos');
      expect(state).not.toContainElement(button);
      expect(button.parentElement).toBe(state.parentElement);
      act(() => {
        profileSelect().focus();
      });
      await user.tab();
      expect(button).toHaveFocus();
    });

    it('rn017 repeats the DELETE: the notice, "Excluindo…", read again every 5 s; at the end, the notice that it was deleted', async () => {
      holdClock();
      const deletes = recordDeletes();
      const rereads = countRereads(SENSEI);
      const { user } = await openScreen('examiner');
      await chooseStalled(user);
      await user.click(resumeButton());

      const notice = await screen.findByText(RESUMED);
      expect(notice.closest('[role="status"]')).not.toBeNull();
      expect(deletes).toEqual([{ url: `${PROFILES_URL}/${SENSEI}`, body: '' }]);
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
      expect(queryResumeButton()).toBeNull();
      expect(profileOptions()).toContain('Perfil do Sensei (excluindo)');
      // The button went away with the focus: the select says the state now.
      await until(() => {
        expect(profileSelect()).toHaveFocus();
      });

      await rereadTimes(rereads, READS_TO_END);
      expect(await screen.findByText(DELETED)).toBeInTheDocument();
      expect(rereads.count).toBe(READS_TO_END);
      expect(profileSelect()).toHaveValue('main');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('rn017 a 202 still stalled (a mark not confirmed, whose start failed again): "pedida", not "retomada"; still "Exclusão parada", no reread, the focus back on "Retomar exclusão"', async () => {
      const stopFixup = emulateFocusFixup();
      onTestFinished(stopFixup);
      holdClock();
      // The API took the DELETE again, but could not start the deletion: 202 as it is, stalled.
      const deletes: string[] = [];
      server.use(
        http.delete(`${PROFILES_URL}/:id`, ({ request }) => {
          deletes.push(request.url);
          return HttpResponse.json({ ...stored(SENSEI) }, { status: 202 });
        }),
      );
      const rereads = countRereads(SENSEI);
      const { user } = await openScreen('examiner');
      await chooseStalled(user);
      await user.click(resumeButton());

      const notice = await screen.findByText(ASKED);
      expect(notice.closest('[role="status"]')).not.toBeNull();
      expect(screen.queryByText(RESUMED)).toBeNull();
      expect(deletes).toEqual([`${PROFILES_URL}/${SENSEI}`]);
      expect(within(profileState()).getByText('Exclusão parada')).toBeInTheDocument();
      expect(profileOptions()).toContain('Perfil do Sensei (exclusão parada)');
      expect(screen.queryByRole('alert')).toBeNull();
      // Disabled while it went (the browser took the focus away): back on it, for a new try.
      await until(() => {
        expect(resumeButton()).toBeEnabled();
        expect(resumeButton()).toHaveFocus();
      });
      passTime(PROFILE_REREAD_MS * 3);
      expect(rereads.count).toBe(0);
    });

    it('rn017 the deletion ended meanwhile (404): the main profile, with the notice that it was deleted', async () => {
      const { user } = await openScreen('examiner');
      await chooseStalled(user);
      db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
      await user.click(resumeButton());
      expect(await screen.findByText(DELETED)).toBeInTheDocument();
      expect(profileSelect()).toHaveValue('main');
      expect(screen.queryByText(GONE)).toBeNull();
      expect(screen.queryByText(RESUME_FAILURE)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      await waitFor(() => {
        expect(profileSelect()).toHaveFocus();
      });
      await waitFor(() => {
        expect(profileOptions()).toEqual(['Principal', 'Perfil de verão (copiando)']);
      });
    });

    it('a 503: the message under the select, still stalled; a new try may go and works', async () => {
      refuseDeletes(() => HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }));
      const { user } = await openScreen('examiner');
      await chooseStalled(user);
      await user.click(resumeButton());
      const alert = (await screen.findByText(RESUME_FAILURE)).closest('[role="alert"]');
      expect(alert).toHaveTextContent(SYSTEM_BUSY);
      expect(within(profileState()).getByText('Exclusão parada')).toBeInTheDocument();
      expect(resumeButton()).toBeEnabled();
      await waitFor(() => {
        expect(resumeButton()).toHaveFocus();
      });

      await user.click(resumeButton());
      expect(await screen.findByText(RESUMED)).toBeInTheDocument();
      expect(screen.queryByText(RESUME_FAILURE)).toBeNull();
      expect(stored(SENSEI).delete_stalled).toBe(false);
    });

    it('a 409: the message, and the profiles reload', async () => {
      const lists = countProfileLists();
      refuseDeletes(() => HttpResponse.json({ message: BUSY }, { status: 409 }));
      const { user } = await openScreen('examiner');
      await chooseStalled(user);
      const before = lists.count;
      await user.click(resumeButton());
      const alert = (await screen.findByText(RESUME_FAILURE)).closest('[role="alert"]');
      expect(alert).toHaveTextContent(BUSY);
      await waitFor(() => {
        expect(lists.count).toBeGreaterThan(before);
      });
    });

    it('sends one DELETE for a double click; the button is disabled while it goes', async () => {
      const request = holdDelete();
      const { user } = await openScreen('examiner');
      await chooseStalled(user);
      await user.dblClick(resumeButton());
      await waitFor(() => {
        expect(resumeButton()).toBeDisabled();
      });
      request.release();
      expect(await screen.findByText(RESUMED)).toBeInTheDocument();
      expect(request.count).toBe(1);
    });
  });

  describe('reads of the profiles on their way during the deletion (#144)', () => {
    it('rn017 a list started before the 202 and landing after it does not take the profile out of "Excluindo…"', async () => {
      const held = gate();
      let hold = false;
      server.use(
        http.get(PROFILES_URL, async () => {
          if (!hold) return undefined;
          hold = false;
          // As the server read it, before the deletion: ready.
          const before = listedNow();
          await held.promise;
          return HttpResponse.json(before);
        }),
      );
      const { user, queryClient } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      hold = true;
      windowRefocus();
      await deleteShown(user);
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();

      held.open();
      await until(() => {
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
      expect(profileOptions()).toContain('Perfil do Sensei (excluindo)');
      expect(queryDeleteButton()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).toBeNull();
      expect(screen.getByText(STARTED)).toBeInTheDocument();
    });

    it('rn017 a reread started before the 202 of "Retomar exclusão" (read stalled) lands without taking it back to "Exclusão parada"', async () => {
      holdClock();
      senseiDeleting(false);
      const { user, queryClient } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei (excluindo)');
      await within(profileState()).findByText('Excluindo…');

      // The deletion stalls on the server; the next reread reads it so, and its answer is held.
      const arrived = gate();
      const held = gate();
      let hold = true;
      server.use(
        http.get(`${PROFILES_URL}/${SENSEI}`, async () => {
          if (!hold) return undefined;
          hold = false;
          senseiDeleting(true);
          const before = { ...stored(SENSEI) };
          arrived.open();
          await held.promise;
          return HttpResponse.json(before);
        }),
      );
      passTime(PROFILE_REREAD_MS);
      await act(() => arrived.promise);
      // The list, read again when the window gets the focus back, shows it stalled.
      windowRefocus();
      await within(profileState()).findByText('Exclusão parada');
      await user.click(resumeButton());
      await screen.findByText(RESUMED);
      expect(stored(SENSEI).delete_stalled).toBe(false);

      // The reread read before the resume lands now.
      held.open();
      await until(() => {
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(within(profileState()).queryByText('Exclusão parada')).toBeNull();
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
      expect(queryResumeButton()).toBeNull();
      expect(profileOptions()).toContain('Perfil do Sensei (excluindo)');
      // The reread goes on, and the deletion with it.
      const items = db.requirements.filter((item) => item.profile_id === SENSEI).length;
      passTime(PROFILE_REREAD_MS);
      await until(() => {
        expect(db.requirements.filter((item) => item.profile_id === SENSEI)).toHaveLength(
          items - MOCK_DELETE_STEP,
        );
      });
    });

    it('a list started after the 202 goes in as read: a profile gone from it goes, with the notice that it was deleted', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      await deleteShown(user);
      db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
      windowRefocus();
      expect(await screen.findByText(DELETED)).toBeInTheDocument();
      expect(profileSelect()).toHaveValue('main');
      expect(screen.queryByText(GONE)).toBeNull();
    });
  });

  describe('refusals of the API, in the dialog', () => {
    it('rn017 an event uses the profile (409): the message of RN017 and only "Fechar"; the profiles reload; the profile stays, and the focus goes back to "Excluir"', async () => {
      const lists = countProfileLists();
      const [, closed] = db.events;
      if (!closed) throw new Error('sem o evento encerrado');
      closed.profile_id = SENSEI;
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const before = lists.count;
      const dialog = await openDialog(user);
      await user.click(confirmButton(dialog));

      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(`${FAILURE}${IN_USE}`);
      expect(within(dialog).queryByText(QUESTION)).toBeNull();
      expect(within(dialog).queryByRole('button', { name: 'Excluir perfil' })).toBeNull();
      expect(within(dialog).queryByRole('button', { name: 'Cancelar' })).toBeNull();
      expect(closeButton(dialog)).toBeEnabled();
      await waitFor(() => {
        expect(lists.count).toBeGreaterThan(before);
      });
      expect(stored(SENSEI).status).toBe('READY');

      await user.click(closeButton(dialog));
      await dialogGone();
      expect(deleteButton()).toHaveFocus();
      expect(profileSelect()).toHaveValue(SENSEI);
      expect(profileOptions()).toContain('Perfil do Sensei');
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
    });

    it('rn017 someone resumed the stalled copy (409): the message and only "Fechar"; the profile copying again, without "Excluir"; the focus on the select', async () => {
      stored(SUMMER).copy_stalled = true;
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil de verão (cópia parada)');
      const dialog = await openDialog(user);
      stored(SUMMER).copy_stalled = false;
      await user.click(confirmButton(dialog));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        `${FAILURE}${COPY_IN_PROGRESS}`,
      );
      expect(within(dialog).queryByRole('button', { name: 'Excluir perfil' })).toBeNull();
      await within(profileState()).findByText(/^Copiando…/);
      expect(queryDeleteButton()).toBeNull();

      await user.keyboard('{Escape}');
      await dialogGone();
      expect(profileSelect()).toHaveFocus();
    });

    it('rn017 another profile is being copied from it (409): the message and only "Fechar"', async () => {
      stored(SUMMER).source_profile_id = SENSEI;
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await user.click(confirmButton(dialog));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        `${FAILURE}${COPY_SOURCE}`,
      );
      expect(within(dialog).queryByRole('button', { name: 'Excluir perfil' })).toBeNull();
      await user.click(closeButton(dialog));
      await dialogGone();
      expect(deleteButton()).toHaveFocus();
      expect(stored(SENSEI).status).toBe('READY');
    });

    it('rn017 the profile gone (404): the message and only "Fechar"; the screen goes back to the main profile with the warning (someone else deleted it); closing leaves the focus on the select', async () => {
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
      await user.click(confirmButton(dialog));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(`${FAILURE}${NOT_FOUND}`);
      expect(within(dialog).queryByRole('button', { name: 'Excluir perfil' })).toBeNull();
      await waitFor(() => {
        expect(profileSelect()).toHaveValue('main');
      });
      expect(screen.getByText(GONE)).toBeInTheDocument();
      expect(screen.queryByText(DELETED)).toBeNull();
      expect(queryDeleteButton()).toBeNull();

      await user.click(closeButton(dialog));
      await dialogGone();
      expect(profileSelect()).toHaveFocus();
      await waitFor(() => {
        expect(profileOptions()).toEqual(['Principal', 'Perfil de verão (copiando)']);
      });
    });

    it('rn017 a 403 of the API: "Sem permissão", the message and only "Fechar"', async () => {
      refuseDeletes(() => HttpResponse.json({ message: MAIN_DELETE }, { status: 403 }));
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      await user.click(confirmButton(dialog));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        `Sem permissão${MAIN_DELETE}`,
      );
      expect(within(dialog).queryByRole('button', { name: 'Excluir perfil' })).toBeNull();
      await user.click(closeButton(dialog));
      await dialogGone();
      expect(deleteButton()).toHaveFocus();
    });

    it('another change on its way (409), a busy system (503) and no connection: the message, the question, and "Excluir perfil" may go again', async () => {
      refuseDeletes(
        () => HttpResponse.json({ message: BUSY }, { status: 409 }),
        () => HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }),
        () => HttpResponse.error(),
      );
      const { user } = await openScreen('examiner');
      await choose(user, 'Perfil do Sensei');
      const dialog = await openDialog(user);
      for (const message of [BUSY, SYSTEM_BUSY, NO_CONNECTION]) {
        await user.click(confirmButton(dialog));
        await waitFor(() => {
          expect(within(dialog).getByRole('alert')).toHaveTextContent(`${FAILURE}${message}`);
        });
        expect(within(dialog).getByText(QUESTION)).toBeInTheDocument();
        expect(cancelButton(dialog)).toBeEnabled();
        expect(confirmButton(dialog)).toBeEnabled();
        expect(stored(SENSEI).status).toBe('READY');
      }
      await user.click(confirmButton(dialog));
      await dialogGone();
      expect(stored(SENSEI).status).toBe('DELETING');
      expect(screen.getByText(STARTED)).toBeInTheDocument();
    });

    it('after a refusal, a focus lost while sending goes back to "Excluir perfil" for a new try, or to "Fechar" when it is all that is left', async () => {
      const stop = emulateFocusFixup();
      try {
        refuseDeletes(() => HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }));
        const { user } = await openScreen('examiner');
        await choose(user, 'Perfil do Sensei');
        const dialog = await openDialog(user);
        let request = holdDelete();
        await user.click(confirmButton(dialog));
        await waitFor(() => {
          expect(confirmButton(dialog)).toBeDisabled();
        });
        expect(document.activeElement).toBe(document.body);
        request.release();
        await within(dialog).findByText(SYSTEM_BUSY);
        await waitFor(() => {
          expect(confirmButton(dialog)).toHaveFocus();
        });

        const [, closed] = db.events;
        if (!closed) throw new Error('sem o evento encerrado');
        closed.profile_id = SENSEI;
        request = holdDelete();
        await user.click(confirmButton(dialog));
        await waitFor(() => {
          expect(confirmButton(dialog)).toBeDisabled();
        });
        request.release();
        await within(dialog).findByText(IN_USE);
        await waitFor(() => {
          expect(closeButton(dialog)).toHaveFocus();
        });
      } finally {
        stop();
      }
    });

    it('the screen behind going back to the main profile while the DELETE is on its way does not take the focus out of the dialog', async () => {
      const stop = emulateFocusFixup();
      try {
        const { user } = await openScreen('examiner');
        await choose(user, 'Perfil do Sensei');
        const dialog = await openDialog(user);
        // Another examiner deleted it; the screen learns it from a list read while the DELETE goes.
        db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
        const request = holdDelete();
        await user.click(confirmButton(dialog));
        await waitFor(() => {
          expect(confirmButton(dialog)).toBeDisabled();
        });
        windowRefocus();
        await waitFor(() => {
          expect(profileSelect()).toHaveValue('main');
        });
        // Not on the title behind the dialog: the dialog gives the focus back when it closes.
        expect(title()).not.toHaveFocus();

        request.release();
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
    it('rn017 the three buttons and the line of the limit under them; the dialog takes the whole screen; the deletion starts', async () => {
      setViewportWidth(390);
      const { user } = await renderApp({ route: '/requisitos', signedInAs: 'examiner' });
      await screen.findByRole('list', { name: 'Requisitos' });
      await screen.findByRole('button', { name: 'Novo perfil' });
      await choose(user, 'Perfil do Sensei');
      const row = deleteButton().closest('[data-profile-actions]');
      if (!row) throw new Error('sem a linha dos botões');
      expect(
        within(row as HTMLElement)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual(['Novo perfil', 'Renomear', 'Excluir']);
      expect(newProfileButton()).toBeDisabled();
      expect(renameButton()).toBeEnabled();
      expect(deleteButton()).toBeEnabled();
      const reason = screen.getByText(LIMIT);
      expect(row).not.toContainElement(reason);
      expect(row.compareDocumentPosition(reason) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      const dialog = await openDialog(user);
      expect(dialog).toHaveAttribute('data-full-screen', 'true');
      await user.click(confirmButton(dialog));
      await dialogGone();
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
      expect(screen.getByText(STARTED)).toBeInTheDocument();
      expect(profileSelect()).toHaveFocus();
    });
  });
});
