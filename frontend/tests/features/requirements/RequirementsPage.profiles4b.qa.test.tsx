/**
 * qa-frontend, #144 step 4b: what the tests of "Novo perfil" and "Retomar cópia" did not cover.
 * Races of the copy cycle (a new profile whose copy ends before its first reread, the answer of
 * a resume after another profile was chosen), another user in the same tab right after a
 * creation, the dialog and the resume by keyboard alone, the limit counted with a profile being
 * deleted and a name counted in code points. (The late list after a resume is the regression
 * `tests/regression/144-lista-atrasada-volta-copia-parada.test.tsx`.)
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../../src/api/queries';
import { COPY_END_SECOND_READ_MS } from '../../../src/api/recentProfiles';
import type { RequirementProfile } from '../../../src/api/types';
import { paths } from '../../../src/app/navigation';
import {
  MOCK_PROFILE_IDS,
  createMockDb,
  mockCopyOf,
  mockRequirements,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { retryWaits } from '../../retryWaits';
import {
  REQUIREMENTS_URL,
  beltId,
  openRequirements,
  replaceText,
  rowDescriptions,
} from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SUMMER = MOCK_PROFILE_IDS.copying;
const STALLED_OPTION = 'Perfil de verão (cópia parada)';
const LIMIT = 'Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro.';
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

function createdId(name = NEW_NAME): string | undefined {
  return db.requirementProfiles.find((profile) => profile.name === name)?.id;
}

function withRoom() {
  db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SUMMER);
  db.requirements = db.requirements.filter((item) => item.profile_id !== SUMMER);
}

function gate() {
  let open: () => void = () => undefined;
  let reach: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return { closed, open, reached, reach };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
}

/**
 * `setInterval`, `Date` and `performance` held (dialogs keep working: frames on `setTimeout`).
 * `performance` is the clock of the records of the profiles (`profileClock`): the end of the
 * copy and the start of each list read are compared on it.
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

/** Checks again on the real clock (`waitFor` polls on the held `setInterval`). */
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

async function chooseStalled(user: UserEvent) {
  await waitFor(() => {
    expect(profileOptions()).toContain(STALLED_OPTION);
  });
  await user.selectOptions(profileSelect(), STALLED_OPTION);
  await within(profileState()).findByText('Cópia parada');
}

function finishCopyOf(id: string) {
  const present = new Set(
    db.requirements.filter((item) => item.profile_id === id).map((item) => item.id),
  );
  for (const item of mockRequirements) {
    const copy = mockCopyOf(item, id);
    if (!present.has(copy.id)) db.requirements.push(copy);
  }
  Object.assign(stored(id), {
    status: 'READY',
    copy_stalled: false,
    copied_items: TOTAL,
    total_items: TOTAL,
  });
}

afterEach(() => {
  vi.useRealTimers();
  focusManager.setFocused(undefined);
});

describe('"Retomar cópia": answers after a change, keyboard (qa, #144 4b)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, stalledCopy: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('the answer of a resume after another profile was chosen: no notice; back on it, copying', async () => {
    const held = gate();
    server.use(
      http.post(`${PROFILES_URL}/:id/copy`, async () => {
        await held.closed;
        return undefined;
      }),
    );
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);
    await user.click(screen.getByRole('button', { name: 'Retomar cópia' }));
    await user.selectOptions(profileSelect(), 'Perfil do Sensei');
    await screen.findByRole('button', { name: 'Novo requisito' });
    held.open();
    await waitFor(() => {
      expect(profileOptions()).toContain('Perfil de verão (copiando)');
    });
    expect(screen.queryByText('Cópia do perfil “Perfil de verão” retomada.')).toBeNull();
    expect(screen.queryByText('Não foi possível retomar a cópia')).toBeNull();
    await user.selectOptions(profileSelect(), 'Perfil de verão (copiando)');
    expect(await within(profileState()).findByText(/^Copiando…/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retomar cópia' })).toBeNull();
  });

  it('the keyboard alone: Tab to "Retomar cópia", Enter resumes; one POST', async () => {
    const posts: string[] = [];
    server.use(
      http.post(`${PROFILES_URL}/:id/copy`, ({ request }) => {
        posts.push(request.url);
        return undefined;
      }),
    );
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);
    act(() => {
      profileSelect().focus();
    });
    await user.tab();
    expect(screen.getByRole('button', { name: 'Retomar cópia' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(
      await screen.findByText('Cópia do perfil “Perfil de verão” retomada.'),
    ).toBeInTheDocument();
    expect(posts).toHaveLength(1);
    await waitFor(() => {
      expect(profileSelect()).toHaveFocus();
    });
  });
});

describe('"Novo perfil": races and keyboard (qa, #144 4b)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('a new profile whose copy ends before its first reread: ready at the reread, the end announced once, the items and a second read', async () => {
    withRoom();
    holdClock();
    const lists: string[] = [];
    const { user } = await openRequirements('examiner');
    await screen.findByRole('button', { name: 'Novo perfil' });
    await user.click(screen.getByRole('button', { name: 'Novo perfil' }));
    const dialog = await screen.findByRole('dialog', { name: 'Novo perfil' });
    await replaceText(user, within(dialog).getByRole('textbox', { name: /^Nome/ }), NEW_NAME);
    await user.click(within(dialog).getByRole('button', { name: 'Criar perfil' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    const id = createdId() ?? '';
    expect(profileSelect()).toHaveValue(id);
    await screen.findByText('Nenhum item copiado nesta faixa até agora.');
    server.use(
      http.get(REQUIREMENTS_URL, ({ request }) => {
        if (new URL(request.url).searchParams.get('profile_id') === id) lists.push(request.url);
        return undefined;
      }),
    );
    // The server copies it all before the first reread.
    finishCopyOf(id);

    passTime(PROFILE_REREAD_MS);
    expect(await screen.findByText(`Cópia do perfil “${NEW_NAME}” concluída.`)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
    const inBelt = mockRequirements.filter(
      (item) => item.belt_id === beltId('Branca/Cinza'),
    ).length;
    await waitFor(() => {
      expect(rowDescriptions()).toHaveLength(inBelt);
    });
    expect(lists).toHaveLength(1);
    passTime(COPY_END_SECOND_READ_MS);
    await until(() => {
      expect(lists).toHaveLength(2);
    });
    passTime(PROFILE_REREAD_MS * 3);
    await settle();
    expect(lists).toHaveLength(2);
    expect(screen.getAllByText(`Cópia do perfil “${NEW_NAME}” concluída.`)).toHaveLength(1);
    expect(profileOptions()).toContain(NEW_NAME);
  });

  it('the keyboard alone: Tab to "Novo perfil", Enter opens, Enter in the name sends; Esc on a new opening closes it', async () => {
    withRoom();
    const { user } = await openRequirements('examiner');
    const button = await screen.findByRole('button', { name: 'Novo perfil' });
    act(() => {
      profileSelect().focus();
    });
    await user.tab();
    expect(button).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Novo perfil' });
    const name = within(dialog).getByRole('textbox', { name: /^Nome/ });
    await waitFor(() => {
      expect(name).toHaveFocus();
    });
    await user.keyboard('Faixa preta 2027');
    await user.tab();
    expect(within(dialog).getByRole('combobox', { name: /^Perfil de origem/ })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Criar perfil' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(createdId('Faixa preta 2027')).toBeDefined();
    expect(profileSelect()).toHaveFocus();
  });

  it('a profile being deleted still counts in the limit (it holds its place): "Novo perfil" disabled with the reason', async () => {
    stored(SUMMER).status = 'DELETING';
    await openRequirements('examiner');
    const button = await screen.findByRole('button', { name: 'Novo perfil' });
    await waitFor(() => {
      expect(button).toBeDisabled();
    });
    expect(button).toHaveAccessibleDescription(LIMIT);
  });

  it('a name of 60 emoji (60 code points, 120 UTF-16 units) goes as the API counts it', async () => {
    withRoom();
    const name = '🥋'.repeat(60);
    const { user } = await openRequirements('examiner');
    await user.click(await screen.findByRole('button', { name: 'Novo perfil' }));
    const dialog = await screen.findByRole('dialog', { name: 'Novo perfil' });
    await replaceText(user, within(dialog).getByRole('textbox', { name: /^Nome/ }), name);
    await user.click(within(dialog).getByRole('button', { name: 'Criar perfil' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(createdId(name)).toBeDefined();
  });

  it('another user in the same tab, seconds after the creation: a 404 of that profile counts at once (no passing retries)', async () => {
    withRoom();
    const { user, router } = await renderApp({ route: paths.requirements, signedInAs: 'master' });
    await screen.findByRole('table', { name: 'Requisitos' });
    await user.click(await screen.findByRole('button', { name: 'Novo perfil' }));
    const dialog = await screen.findByRole('dialog', { name: 'Novo perfil' });
    await replaceText(user, within(dialog).getByRole('textbox', { name: /^Nome/ }), NEW_NAME);
    await user.click(within(dialog).getByRole('button', { name: 'Criar perfil' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    const id = createdId() ?? '';
    await screen.findByText('Nenhum item copiado nesta faixa até agora.');

    await user.click(await screen.findByRole('button', { name: 'Sair' }));
    await screen.findByRole('heading', { level: 1, name: 'Entrar' });
    await user.type(await screen.findByLabelText(/^E-mail/), 'examinador@example.com');
    await user.type(screen.getByLabelText(/^Senha/), 'senha-teste');
    await user.click(screen.getByRole('button', { name: 'Entrar' }));
    await screen.findByRole('button', { name: 'Sair' });
    // The items of the profile answer 404 now (for this user, it is just a profile): it is gone
    // on the server. As in the API, the list of profiles read after that 404 no longer has it
    // (both read the same item of the profiles, consistently: `backend/README.md`). A mock list
    // that still had it could land before the screen drew the profile gone, and the screen
    // would stay on it with the error of its items, which the API never brings about.
    server.use(
      http.get(REQUIREMENTS_URL, ({ request }) => {
        if (new URL(request.url).searchParams.get('profile_id') !== id) return undefined;
        db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== id);
        return HttpResponse.json(
          { message: 'Perfil de requisitos não encontrado' },
          { status: 404 },
        );
      }),
    );
    await act(async () => {
      await router.navigate(paths.requirements);
    });
    await screen.findByRole('table', { name: 'Requisitos' });
    await waitFor(() => {
      expect(profileOptions()).toContain(`${NEW_NAME} (copiando)`);
    });
    retryWaits.length = 0;
    await user.selectOptions(profileSelect(), `${NEW_NAME} (copiando)`);
    // The notice of the profile gone (not the error of its items, which has the same message):
    // drawn with the main profile, in the same render.
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Perfil de requisitos não encontrado');
    expect(alert).toHaveTextContent('A lista mostra agora o perfil principal.');
    expect(retryWaits).toEqual([]);
    expect(profileSelect()).toHaveValue('main');
    expect(screen.queryByText('Não foi possível carregar os requisitos')).toBeNull();
  });
});
