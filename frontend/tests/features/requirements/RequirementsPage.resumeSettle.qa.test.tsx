/**
 * qa-frontend, #144 step 4b (retest of the fix): the rule of a read of the profiles that started
 * before the 202 of "Retomar cópia" (`settleResumedCopy`), in its corners on the screen. A read
 * that started before the 202 but was read on the server after the resume, with the copy ended
 * meanwhile (`READY`), goes in as read (the list and the reread); two copies resumed one after
 * the other keep both copying against a list read before both; and "Retomar cópia", out of the
 * select's description, keeps its role, its name and its place in the Tab order.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../../src/api/queries';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import {
  MOCK_PROFILE_IDS,
  createMockDb,
  mockCopyOf,
  mockRequirements,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { openRequirements } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SUMMER = MOCK_PROFILE_IDS.copying;
const SENSEI = MOCK_PROFILE_IDS.ready;
const STALLED_OPTION = 'Perfil de verão (cópia parada)';
const COPYING_LOCK = 'Somente leitura até o fim da cópia.';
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

function resumeButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Retomar cópia' });
}

/** The profiles as the server lists them now (the main one first, then by name). */
function listAsServer(): RequirementProfile[] {
  const others = db.requirementProfiles
    .map((profile) => ({ ...profile }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  return [{ ...MAIN_PROFILE }, ...others];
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

function windowRefocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
}

function passTime(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

/** Checks again on the real clock (`waitFor` polls on a held `setInterval`). */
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

async function chooseStalled(user: UserEvent, option = STALLED_OPTION) {
  await waitFor(() => {
    expect(profileOptions()).toContain(option);
  });
  await user.selectOptions(profileSelect(), option);
  await within(profileState()).findByText('Cópia parada');
}

afterEach(() => {
  vi.useRealTimers();
  focusManager.setFocused(undefined);
});

describe('a read started before the 202 of "Retomar cópia" (qa, #144 4b retest)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, stalledCopy: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('rn017 a list started before the 202, read on the server after the resume with the copy ended: ready, the end announced', async () => {
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);

    // The list leaves before the resume; the server reads it only after the 202, when the
    // resumed copy has ended.
    const held = gate();
    let hold = true;
    server.use(
      http.get(PROFILES_URL, async () => {
        if (!hold) return undefined;
        hold = false;
        held.reach();
        await held.closed;
        finishCopyOf(SUMMER);
        return HttpResponse.json(listAsServer());
      }),
    );
    windowRefocus();
    await act(async () => {
      await held.reached;
    });
    await user.click(resumeButton());
    await screen.findByText('Cópia do perfil “Perfil de verão” retomada.');

    held.open();
    expect(
      await screen.findByText('Cópia do perfil “Perfil de verão” concluída.'),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
    expect(document.querySelector('[data-profile-state]')).toBeNull();
    expect(profileOptions()).toContain('Perfil de verão');
    expect(screen.queryByRole('button', { name: 'Retomar cópia' })).toBeNull();
  });

  it('rn017 a reread started before the 202, read on the server after it with the copy ended: ready', async () => {
    // `performance` too: the clock of the records of the profiles (`profileClock`).
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
    stored(SUMMER).copy_stalled = false;
    const { user, queryClient } = await openRequirements('examiner');
    await user.selectOptions(profileSelect(), 'Perfil de verão (copiando)');
    await within(profileState()).findByText(/^Copiando…/);

    // The next reread leaves while the copy is going on; meanwhile the copy stalls, the list
    // shows it, and the examiner resumes it. The server reads the reread after the resume, when
    // the copy has ended.
    const held = gate();
    let hold = true;
    server.use(
      http.get(`${PROFILES_URL}/${SUMMER}`, async () => {
        if (!hold) return undefined;
        hold = false;
        stored(SUMMER).copy_stalled = true;
        held.reach();
        await held.closed;
        finishCopyOf(SUMMER);
        return HttpResponse.json({ ...stored(SUMMER) });
      }),
    );
    passTime(PROFILE_REREAD_MS);
    await act(async () => {
      await held.reached;
    });
    windowRefocus();
    await within(profileState()).findByText('Cópia parada');
    await user.click(resumeButton());
    await screen.findByText('Cópia do perfil “Perfil de verão” retomada.');

    held.open();
    await until(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    await until(() => {
      expect(document.querySelector('[data-profile-state]')).toBeNull();
    });
    expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
    expect(profileOptions()).toContain('Perfil de verão');
  });

  it('rn017 two copies resumed one after the other: a list read before both keeps both copying', async () => {
    // "Perfil do Sensei" is a stalled copy too.
    Object.assign(stored(SENSEI), { status: 'COPYING', copy_stalled: true, copied_items: 8 });
    db.requirements = db.requirements.filter(
      (item) =>
        item.profile_id !== SENSEI ||
        mockRequirements.slice(0, 8).some((source) => mockCopyOf(source, SENSEI).id === item.id),
    );
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);

    // A list read on the server now (both stalled), its answer held.
    const held = gate();
    let hold = true;
    server.use(
      http.get(PROFILES_URL, async () => {
        if (!hold) return undefined;
        hold = false;
        const before = listAsServer();
        held.reach();
        await held.closed;
        return HttpResponse.json(before);
      }),
    );
    windowRefocus();
    await act(async () => {
      await held.reached;
    });
    await user.click(resumeButton());
    await screen.findByText('Cópia do perfil “Perfil de verão” retomada.');
    await chooseStalled(user, 'Perfil do Sensei (cópia parada)');
    await user.click(resumeButton());
    await screen.findByText('Cópia do perfil “Perfil do Sensei” retomada.');
    expect(stored(SENSEI).copy_stalled).toBe(false);
    expect(stored(SUMMER).copy_stalled).toBe(false);

    held.open();
    await settle();
    expect(profileOptions()).toEqual([
      'Principal',
      'Perfil de verão (copiando)',
      'Perfil do Sensei (copiando)',
    ]);
    expect(within(profileState()).getByText(/^Copiando…/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retomar cópia' })).toBeNull();
  });

  it('a list started after the 202 that shows the copy stalled again goes in (a real stall later)', async () => {
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);
    await user.click(resumeButton());
    await screen.findByText('Cópia do perfil “Perfil de verão” retomada.');
    await within(profileState()).findByText(/^Copiando…/);

    // Much later the resumed copy stalls again on the server; a new list shows it.
    stored(SUMMER).copy_stalled = true;
    windowRefocus();
    expect(await within(profileState()).findByText('Cópia parada')).toBeInTheDocument();
    expect(resumeButton()).toBeEnabled();
  });
});

describe('"Retomar cópia" out of the description (qa, #144 4b retest)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, stalledCopy: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('a button named "Retomar cópia", not in the description; Tab and Shift+Tab: select ↔ button → next action', async () => {
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);
    const button = resumeButton();
    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveAccessibleName('Retomar cópia');
    expect(button).not.toHaveAttribute('aria-hidden');
    expect(profileSelect()).toHaveAccessibleDescription(`Cópia parada ${COPYING_LOCK}`);
    const describedBy = profileSelect().getAttribute('aria-describedby') ?? '';
    for (const id of describedBy.split(/\s+/).filter(Boolean)) {
      const described = document.getElementById(id);
      expect(described).not.toBeNull();
      expect(described).not.toContainElement(button);
    }
    // The button is not in the label either (it would join the select's name).
    expect(profileSelect()).toHaveAccessibleName('Perfil de requisitos');

    act(() => {
      profileSelect().focus();
    });
    await user.tab();
    expect(button).toHaveFocus();
    await user.tab({ shift: true });
    expect(profileSelect()).toHaveFocus();
    await user.tab();
    await user.tab();
    // Past the button, the focus leaves the select's block (the next action of the screen).
    expect(document.activeElement).not.toBe(button);
    expect(document.activeElement).not.toBe(profileSelect());
    expect(document.activeElement).not.toBe(document.body);
  });

  it('no stalled copy, no button and nothing between the select and its description', async () => {
    stored(SUMMER).copy_stalled = false;
    const { user } = await openRequirements('examiner');
    await user.selectOptions(profileSelect(), 'Perfil de verão (copiando)');
    await within(profileState()).findByText(/^Copiando…/);
    expect(screen.queryByRole('button', { name: 'Retomar cópia' })).toBeNull();
    expect(profileSelect()).toHaveAccessibleDescription(
      new RegExp(`^Copiando… \\(8 de ${String(TOTAL)}\\) ${COPYING_LOCK}$`),
    );
    // A ready profile: no description at all.
    await user.selectOptions(profileSelect(), 'Perfil do Sensei');
    await screen.findByRole('button', { name: 'Novo requisito' });
    expect(profileSelect()).not.toHaveAttribute('aria-describedby');
  });
});
