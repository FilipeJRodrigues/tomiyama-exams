/**
 * qa-frontend, #144 step 4c: what the tests of "Renomear" and "Excluir" did not cover. A rename
 * followed by a deletion (the names in the dialog and in the notices), the name of a profile
 * being deleted refused before sending, "Retomar exclusão" by keyboard alone, a list started
 * before the end of a deletion that lands after its 404, and another user in the same tab after a
 * deletion started. Round 2: the 200 of a rename read before the end of the copy and landing after
 * a reread that saw the profile ready, the question of "Excluir perfil" as the description of the
 * dialog, and "Excluir perfil" confirmed after another examiner started the deletion. (The focus
 * taken behind the other dialogs of the screen when the profile shown changes is the regression
 * `tests/regression/144-foco-atras-da-janela-troca-de-perfil.test.tsx`.)
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../../src/api/queries';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import { paths } from '../../../src/app/navigation';
import { compareByName } from '../../../src/lib/text';
import {
  MOCK_PROFILE_IDS,
  createMockDb,
  mockRequirements,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { openRequirements, replaceText } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;
const TOTAL = mockRequirements.length;
const NAME_TAKEN = 'Já existe um perfil de requisitos com este nome';
const GONE = 'O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.';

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

function listedNow(): RequirementProfile[] {
  return [
    { ...MAIN_PROFILE },
    ...[...db.requirementProfiles].sort(compareByName).map((profile) => ({ ...profile })),
  ];
}

async function openScreen(role: 'master' | 'examiner' = 'examiner') {
  const result = await openRequirements(role);
  await screen.findByRole('button', { name: 'Novo perfil' });
  return result;
}

async function choose(user: UserEvent, option: string) {
  await waitFor(() => {
    expect(profileOptions()).toContain(option);
  });
  await user.selectOptions(profileSelect(), option);
  await waitFor(() => {
    expect(profileSelect().selectedOptions[0]?.textContent).toBe(option);
  });
}

function windowRefocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

async function dialogGone() {
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
}

function senseiDeleting(stalled: boolean) {
  Object.assign(stored(SENSEI), {
    status: 'DELETING',
    delete_updated_at: stalled ? null : '2026-12-11T12:00:00+00:00',
    delete_stalled: stalled,
  });
}

/** A gate for a request held on its way: `open()` lets it land. */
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
 * The clock of the reread (`setInterval`), `Date` and `performance` (`profileClock`), moved only
 * by `passTime`; the animation frames run on `setTimeout`, so the dialogs open and close as usual.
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
    vi.useRealTimers();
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

/** Records the method of every request under `/requirement-profiles/{id}`. */
function recordProfileWrites(): string[] {
  const writes: string[] = [];
  const record = ({ request }: { request: Request }) => {
    if (request.method !== 'GET') writes.push(request.method);
    return undefined;
  };
  server.use(http.all(`${PROFILES_URL}/:id`, record));
  return writes;
}

describe('qa-frontend #144 4c: "Renomear" and "Excluir" beyond the tests of the step', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
  });

  it('rn017 renamed and then deleted: the question, the notice of the start and the one of the end carry the new name', async () => {
    const { user } = await openScreen('examiner');
    await choose(user, 'Perfil do Sensei');
    await user.click(screen.getByRole('button', { name: 'Renomear' }));
    let dialog = await screen.findByRole('dialog', { name: 'Renomear perfil' });
    await replaceText(user, within(dialog).getByRole('textbox', { name: /^Nome/ }), 'Ação 2027');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await dialogGone();
    expect(screen.getByText('Perfil renomeado para “Ação 2027”.')).toBeInTheDocument();
    // Where the API lists it: "Ação 2027" before "Perfil de verão" (accents and case ignored).
    expect(profileOptions()).toEqual(['Principal', 'Ação 2027', 'Perfil de verão (copiando)']);

    await user.click(screen.getByRole('button', { name: 'Excluir' }));
    dialog = await screen.findByRole('dialog', { name: 'Excluir perfil' });
    expect(
      within(dialog).getByText(
        'Excluir o perfil “Ação 2027”? Os requisitos dele serão apagados, e isso não pode ser desfeito.',
      ),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Excluir perfil' }));
    await dialogGone();
    expect(screen.getByText('Exclusão do perfil “Ação 2027” iniciada.')).toBeInTheDocument();
    expect(profileOptions()).toContain('Ação 2027 (excluindo)');

    db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
    windowRefocus();
    expect(await screen.findByText('Perfil “Ação 2027” excluído.')).toBeInTheDocument();
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it('rn017 the name of a profile being deleted is still taken (as the API counts it): refused in the field, no PUT', async () => {
    const writes = recordProfileWrites();
    stored(MOCK_PROFILE_IDS.copying).copy_stalled = true;
    senseiDeleting(false);
    const { user } = await openScreen('examiner');
    await choose(user, 'Perfil de verão (cópia parada)');
    await user.click(screen.getByRole('button', { name: 'Renomear' }));
    const dialog = await screen.findByRole('dialog', { name: 'Renomear perfil' });
    const field = within(dialog).getByRole('textbox', { name: /^Nome/ });
    await replaceText(user, field, 'perfil do SENSÉI');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await waitFor(() => {
      expect(field).toHaveAccessibleDescription(expect.stringContaining(NAME_TAKEN));
    });
    expect(field).toHaveFocus();
    expect(writes).toEqual([]);
  });

  it('rn017 "Retomar exclusão" by keyboard alone: Enter twice sends one DELETE; the focus goes to the select, which says "Excluindo…"', async () => {
    senseiDeleting(true);
    const writes = recordProfileWrites();
    const { user } = await openScreen('examiner');
    await choose(user, 'Perfil do Sensei (exclusão parada)');
    act(() => {
      profileSelect().focus();
    });
    await user.tab();
    const button = screen.getByRole('button', { name: 'Retomar exclusão' });
    expect(button).toHaveFocus();
    await user.keyboard('{Enter}{Enter}');
    expect(
      await screen.findByText('Exclusão do perfil “Perfil do Sensei” retomada.'),
    ).toBeInTheDocument();
    expect(writes).toEqual(['DELETE']);
    expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
    await waitFor(() => {
      expect(profileSelect()).toHaveFocus();
    });
    expect(profileSelect()).toHaveAccessibleDescription(
      'Excluindo… Somente leitura: o perfil está sendo excluído.',
    );
  });

  it('rn017 a list started before the end of the deletion and landing after its 404 does not bring the profile back', async () => {
    senseiDeleting(true);
    const { user, queryClient } = await openScreen('examiner');
    await choose(user, 'Perfil do Sensei (exclusão parada)');
    // A list read now (the window got the focus back), on its way: the server read it stalled.
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let hold = true;
    server.use(
      http.get(PROFILES_URL, async () => {
        if (!hold) return undefined;
        hold = false;
        const before = listedNow();
        await gate;
        return HttpResponse.json(before);
      }),
    );
    windowRefocus();
    // Everything else read again on the focus has landed; only the list is on its way.
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(1);
    });
    // The deletion ends on the server just before "Retomar exclusão": its DELETE gets the 404.
    server.use(
      http.delete(`${PROFILES_URL}/:id`, () => {
        db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
        return undefined;
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Retomar exclusão' }));
    expect(await screen.findByText('Perfil “Perfil do Sensei” excluído.')).toBeInTheDocument();
    open();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(profileOptions()).toEqual(['Principal', 'Perfil de verão (copiando)']);
    expect(profileSelect()).toHaveValue('main');
    expect(screen.getByRole('button', { name: 'Novo perfil' })).toBeEnabled();
  });

  it('another user in the same tab after the deletion started: its end is, for them, the warning of a profile gone (not "excluído")', async () => {
    const { user, router } = await renderApp({ route: paths.requirements, signedInAs: 'master' });
    await screen.findByRole('table', { name: 'Requisitos' });
    await screen.findByRole('button', { name: 'Novo perfil' });
    await choose(user, 'Perfil do Sensei');
    await user.click(screen.getByRole('button', { name: 'Excluir' }));
    const dialog = await screen.findByRole('dialog', { name: 'Excluir perfil' });
    await user.click(within(dialog).getByRole('button', { name: 'Excluir perfil' }));
    await dialogGone();
    await within(profileState()).findByText('Excluindo…');

    await user.click(await screen.findByRole('button', { name: 'Sair' }));
    await screen.findByRole('heading', { level: 1, name: 'Entrar' });
    await user.type(await screen.findByLabelText(/^E-mail/), 'examinador@example.com');
    await user.type(screen.getByLabelText(/^Senha/), 'senha-teste');
    await user.click(screen.getByRole('button', { name: 'Entrar' }));
    await screen.findByRole('button', { name: 'Sair' });
    await act(async () => {
      await router.navigate(paths.requirements);
    });
    await screen.findByRole('table', { name: 'Requisitos' });
    await choose(user, 'Perfil do Sensei (excluindo)');

    db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
    windowRefocus();
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    expect(screen.queryByText('Perfil “Perfil do Sensei” excluído.')).toBeNull();
    expect(profileSelect()).toHaveValue('main');
  });

  it('rn017 the 200 of a rename read before the end of the copy, landing after a reread that saw it ready, does not take the profile back to "Copiando…"', async () => {
    holdClock();
    // The PUT reads the profile copying on the server, and its 200 is held on the way.
    const putHeld = gate();
    const putArrived = gate();
    server.use(
      http.put(`${PROFILES_URL}/:id`, async ({ request }) => {
        const body = (await request.clone().json()) as { name: string };
        const before = { ...stored(SUMMER), name: body.name };
        stored(SUMMER).name = body.name;
        putArrived.open();
        await putHeld.promise;
        return HttpResponse.json(before);
      }),
    );
    const { user } = await openScreen('examiner');
    await choose(user, 'Perfil de verão (copiando)');
    await user.click(screen.getByRole('button', { name: 'Renomear' }));
    const dialog = await screen.findByRole('dialog', { name: 'Renomear perfil' });
    await replaceText(user, within(dialog).getByRole('textbox', { name: /^Nome/ }), 'Inverno');
    await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
    await act(() => putArrived.promise);

    // The copy ends on the server; the reread (5 s later) sees it ready and lands first.
    Object.assign(stored(SUMMER), { status: 'READY', copied_items: TOTAL, total_items: TOTAL });
    db.requirements = [
      ...db.requirements.filter((item) => item.profile_id !== SUMMER),
      ...db.requirements
        .filter((item) => item.profile_id === SENSEI)
        .map((item) => ({ ...item, id: `${item.id}-s`, profile_id: SUMMER })),
    ];
    passTime(PROFILE_REREAD_MS);
    await waitFor(() => {
      expect(profileOptions()).toContain('Inverno');
    });

    putHeld.open();
    await dialogGone();
    expect(screen.getByText('Perfil renomeado para “Inverno”.')).toBeInTheDocument();
    expect(document.querySelector('[data-profile-state]')?.textContent ?? '').not.toContain(
      'Copiando',
    );
    expect(profileOptions()).toEqual(['Principal', 'Inverno', 'Perfil do Sensei']);
    expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
  });

  it('"Excluir perfil": the question is the description of the dialog (a screen reader says it with the title)', async () => {
    const { user } = await openScreen('examiner');
    await choose(user, 'Perfil do Sensei');
    await user.click(screen.getByRole('button', { name: 'Excluir' }));
    const dialog = await screen.findByRole('dialog', { name: 'Excluir perfil' });
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    expect(dialog).toHaveAccessibleDescription(
      expect.stringContaining('Excluir o perfil “Perfil do Sensei”?'),
    );
  });

  it('rn017 another examiner started the deletion while the dialog is open: "Excluir perfil" gets the 202 of a repeated DELETE, and the screen follows it to the end', async () => {
    const { user } = await openScreen('examiner');
    await choose(user, 'Perfil do Sensei');
    await user.click(screen.getByRole('button', { name: 'Excluir' }));
    const dialog = await screen.findByRole('dialog', { name: 'Excluir perfil' });
    Object.assign(stored(SENSEI), {
      status: 'DELETING',
      delete_updated_at: new Date().toISOString(),
      delete_stalled: false,
    });
    windowRefocus();
    await waitFor(() => {
      expect(profileOptions()).toContain('Perfil do Sensei (excluindo)');
    });
    expect(screen.queryByRole('button', { name: 'Excluir' })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Excluir perfil' }));
    await dialogGone();
    expect(screen.getByText('Exclusão do perfil “Perfil do Sensei” iniciada.')).toBeInTheDocument();
    expect(profileSelect()).toHaveFocus();

    db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== SENSEI);
    windowRefocus();
    expect(await screen.findByText('Perfil “Perfil do Sensei” excluído.')).toBeInTheDocument();
    expect(profileSelect()).toHaveValue('main');
  });
});
