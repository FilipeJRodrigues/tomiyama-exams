/**
 * "Retomar cópia" and the end of a copy on the requirements screen (§ 6.5, § 3.2.1, RN017, #144,
 * step 4b): a stalled copy has the button beside its "Cópia parada" seal, for any examiner; the
 * 202 shows the profile copying again (read again every 5 s), and every refusal of the API shows
 * its message under the select (the profiles reload on a 409; a 404 takes the profile away). The
 * end of a copy reloads the profile's list at once and once more ~2 s later: the index of the
 * items is eventually consistent, and the last items copied may be missing from the first reload.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../../src/api/queries';
import { COPY_END_SECOND_READ_MS } from '../../../src/api/recentProfiles';
import type { Requirement, RequirementProfile } from '../../../src/api/types';
import { paths } from '../../../src/app/navigation';
import {
  MOCK_PROFILE_IDS,
  createMockDb,
  mockCopyOf,
  mockRequirements,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { Styles, loadStyles } from '../../computedCss';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import { REQUIREMENTS_URL, beltFilter, beltId, openRequirements, rowDescriptions } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SUMMER = MOCK_PROFILE_IDS.copying;
const COPY_URL = `${PROFILES_URL}/${SUMMER}/copy`;
const COPYING_LOCK = 'Somente leitura até o fim da cópia.';
const DELETING_LOCK = 'Somente leitura: o perfil está sendo excluído.';
const MAIN_LOCK = 'Somente leitura: só o administrador master altera o perfil principal.';
const STALLED_OPTION = 'Perfil de verão (cópia parada)';
const BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';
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

function queryResumeButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Retomar cópia' });
}

/** The refusal of "Retomar cópia", under the select. */
async function findRefusal(): Promise<HTMLElement> {
  const title = await screen.findByText('Não foi possível retomar a cópia');
  const alert = title.closest<HTMLElement>('[role="alert"]');
  if (!alert) throw new Error('sem o aviso da recusa');
  return alert;
}

function queryRefusal(): HTMLElement | null {
  return screen.queryByText('Não foi possível retomar a cópia');
}

/** The background copy of "Perfil de verão" ends on the server: every item, and READY. */
function finishCopy(items: readonly Requirement[] = mockRequirements) {
  const present = new Set(
    db.requirements.filter((item) => item.profile_id === SUMMER).map((item) => item.id),
  );
  for (const item of items) {
    const copy = mockCopyOf(item, SUMMER);
    if (!present.has(copy.id)) db.requirements.push(copy);
  }
  Object.assign(stored(SUMMER), {
    status: 'READY',
    copy_stalled: false,
    copied_items: TOTAL,
    total_items: TOTAL,
  });
}

interface CopyRequest {
  method: string;
  url: string;
  body: string;
}

/** Records every `POST …/copy`, letting the mock answer. */
function recordResumes(): CopyRequest[] {
  const requests: CopyRequest[] = [];
  server.use(
    http.post(`${PROFILES_URL}/:id/copy`, async ({ request }) => {
      requests.push({
        method: request.method,
        url: request.url,
        body: await request.clone().text(),
      });
      return undefined;
    }),
  );
  return requests;
}

/** Every `GET /requirements` of "Perfil de verão" (its belt), letting the mock answer. */
function recordSummerLists(): string[] {
  const reads: string[] = [];
  server.use(
    http.get(REQUIREMENTS_URL, ({ request }) => {
      const params = new URL(request.url).searchParams;
      if (params.get('profile_id') === SUMMER) reads.push(params.get('belt_id') ?? '');
      return undefined;
    }),
  );
  return reads;
}

/** jsdom lacks the HTML "focus fixup": a focused button that turns disabled loses the focus. */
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
 * The clock of the reread and of the second read (`setInterval`), `Date` and `performance` (the
 * clock of the end of a copy, of the start of a read and of a resume, `profileClock`), by
 * `passTime`.
 */
function holdClock() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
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

async function chooseStalled(user: UserEvent) {
  await waitFor(() => {
    expect(profileOptions()).toContain(STALLED_OPTION);
  });
  await user.selectOptions(profileSelect(), STALLED_OPTION);
  await within(profileState()).findByText('Cópia parada');
}

describe('"Retomar cópia" (§ 6.5, #144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, stalledCopy: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn017 any examiner sees it beside the "Cópia parada" seal; the items stay read only', async () => {
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);
    const state = profileState();
    expect(resumeButton()).toBeEnabled();
    expect(within(state).getByText(COPYING_LOCK)).toBeInTheDocument();
    // The seal and the lock are said with the select; the button is not part of that
    // description (said as a state, it would have no role), but on the line of the state.
    expect(profileSelect()).toHaveAccessibleDescription(`Cópia parada ${COPYING_LOCK}`);
    expect(state).not.toContainElement(resumeButton());
    expect(resumeButton().parentElement).toBe(state.parentElement);
    expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
    // Tab from the select reaches it first.
    act(() => {
      profileSelect().focus();
    });
    await user.tab();
    expect(resumeButton()).toHaveFocus();
  });

  it('rn017 not offered for a copy going on, a ready profile nor the main one', async () => {
    stored(SUMMER).copy_stalled = false;
    const { user } = await openRequirements('master');
    expect(queryResumeButton()).toBeNull();
    await user.selectOptions(profileSelect(), 'Perfil de verão (copiando)');
    await within(profileState()).findByText(/^Copiando…/);
    expect(queryResumeButton()).toBeNull();
    await user.selectOptions(profileSelect(), 'Perfil do Sensei');
    await screen.findByRole('button', { name: 'Novo requisito' });
    expect(queryResumeButton()).toBeNull();
  });

  it('rn017 resumes: the POST without a body; the profile copying again, the notice, the focus on the select and the reread every 5 s', async () => {
    holdClock();
    const requests = recordResumes();
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);
    await user.click(resumeButton());

    const notice = await screen.findByText('Cópia do perfil “Perfil de verão” retomada.');
    expect(notice.closest('[role="status"]')).not.toBeNull();
    expect(requests).toEqual([{ method: 'POST', url: COPY_URL, body: '' }]);
    expect(within(profileState()).getByText(`Copiando… (8 de ${String(TOTAL)})`)).toBeVisible();
    expect(within(profileState()).getByText(COPYING_LOCK)).toBeInTheDocument();
    expect(queryResumeButton()).toBeNull();
    expect(profileOptions()).toContain('Perfil de verão (copiando)');
    // The button went away with the focus: the select says the state now. (A move of the focus
    // changes nothing on the page: `until`, as the clock of `waitFor` is held.)
    await until(() => {
      expect(profileSelect()).toHaveFocus();
    });
    expect(queryRefusal()).toBeNull();

    passTime(PROFILE_REREAD_MS);
    expect(
      await within(profileState()).findByText(`Copiando… (16 de ${String(TOTAL)})`),
    ).toBeInTheDocument();
  });

  it('rn017 a reread on its way, read on the server before the resume, lands without taking the profile back to "Cópia parada"', async () => {
    holdClock();
    stored(SUMMER).copy_stalled = false;
    const { user, queryClient } = await openRequirements('examiner');
    await user.selectOptions(profileSelect(), 'Perfil de verão (copiando)');
    await within(profileState()).findByText(/^Copiando…/);

    // The copy stalls on the server; the next reread reads it so, and its answer is held.
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let open: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      open = resolve;
    });
    let hold = true;
    server.use(
      http.get(`${PROFILES_URL}/${SUMMER}`, async () => {
        if (!hold) return undefined;
        hold = false;
        stored(SUMMER).copy_stalled = true;
        const before = { ...stored(SUMMER) };
        reach();
        await closed;
        return HttpResponse.json(before);
      }),
    );
    passTime(PROFILE_REREAD_MS);
    await act(async () => {
      await reached;
    });
    // The list, read again when the window gets the focus back, shows the copy stalled.
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    try {
      await within(profileState()).findByText('Cópia parada');
      await user.click(resumeButton());
      await screen.findByText('Cópia do perfil “Perfil de verão” retomada.');
      expect(stored(SUMMER).copy_stalled).toBe(false);

      // The reread read before the resume lands now.
      open();
      await until(() => {
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(within(profileState()).queryByText('Cópia parada')).toBeNull();
      expect(within(profileState()).getByText(/^Copiando…/)).toBeInTheDocument();
      expect(queryResumeButton()).toBeNull();
      expect(profileOptions()).toContain('Perfil de verão (copiando)');
      // The reread goes on, with the progress of the copy resumed.
      passTime(PROFILE_REREAD_MS);
      expect(
        await within(profileState()).findByText(`Copiando… (16 de ${String(TOTAL)})`),
      ).toBeInTheDocument();
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('sends one POST for a double click', async () => {
    const requests = recordResumes();
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);
    await user.dblClick(resumeButton());
    await screen.findByText('Cópia do perfil “Perfil de verão” retomada.');
    expect(requests).toHaveLength(1);
  });

  describe('refusals', () => {
    it('rn017 the copy had already ended (409): the message, and the profiles reload, ready', async () => {
      const { user } = await openRequirements('examiner');
      await chooseStalled(user);
      finishCopy();
      await user.click(resumeButton());
      const alert = await findRefusal();
      expect(alert).toHaveTextContent('A cópia deste perfil já terminou');
      expect(
        await screen.findByText('Cópia do perfil “Perfil de verão” concluída.'),
      ).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
      expect(document.querySelector('[data-profile-state]')).toBeNull();
      expect(profileOptions()).toContain('Perfil de verão');
      await waitFor(() => {
        expect(profileSelect()).toHaveFocus();
      });
    });

    it('rn017 someone else resumed it (409 "em andamento"): the message, and the profile copying', async () => {
      const { user } = await openRequirements('examiner');
      await chooseStalled(user);
      stored(SUMMER).copy_stalled = false;
      await user.click(resumeButton());
      expect(await findRefusal()).toHaveTextContent(
        'A cópia deste perfil está em andamento. Aguarde.',
      );
      expect(await within(profileState()).findByText(/^Copiando…/)).toBeInTheDocument();
      expect(queryResumeButton()).toBeNull();
      await waitFor(() => {
        expect(profileSelect()).toHaveFocus();
      });
    });

    it('rn017 the profile is being deleted (409): the message, and "Excluindo…"', async () => {
      const { user } = await openRequirements('examiner');
      await chooseStalled(user);
      stored(SUMMER).status = 'DELETING';
      await user.click(resumeButton());
      expect(await findRefusal()).toHaveTextContent('O perfil está sendo excluído');
      expect(await within(profileState()).findByText('Excluindo…')).toBeInTheDocument();
      expect(within(profileState()).getByText(DELETING_LOCK)).toBeInTheDocument();
      expect(queryResumeButton()).toBeNull();
    });

    it('a 503: the message, the copy still stalled; a new try may go and works', async () => {
      server.use(
        http.post(COPY_URL, () => HttpResponse.json({ message: BUSY }, { status: 503 }), {
          once: true,
        }),
      );
      const { user } = await openRequirements('examiner');
      await chooseStalled(user);
      await user.click(resumeButton());
      expect(await findRefusal()).toHaveTextContent(BUSY);
      expect(within(profileState()).getByText('Cópia parada')).toBeInTheDocument();
      expect(resumeButton()).toBeEnabled();

      await user.click(resumeButton());
      expect(
        await screen.findByText('Cópia do perfil “Perfil de verão” retomada.'),
      ).toBeInTheDocument();
      expect(queryRefusal()).toBeNull();
    });

    it('rn017 the profile is gone (404): back to the main profile, with the message of a profile gone', async () => {
      const { user } = await openRequirements('examiner');
      await chooseStalled(user);
      db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SUMMER);
      await user.click(resumeButton());
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Perfil de requisitos não encontrado');
      expect(alert).toHaveTextContent(
        'O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.',
      );
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      // The refusal was about the profile that went away: not shown on the main one.
      expect(queryRefusal()).toBeNull();
      await waitFor(() => {
        expect(profileSelect()).toHaveFocus();
      });
    });

    it('after a 503, a focus lost while it went goes back to "Retomar cópia"; closing the message too', async () => {
      const stop = emulateFocusFixup();
      try {
        let open: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          open = resolve;
        });
        server.use(
          http.post(
            COPY_URL,
            async () => {
              await gate;
              return HttpResponse.json({ message: BUSY }, { status: 503 });
            },
            { once: true },
          ),
        );
        const { user } = await openRequirements('examiner');
        await chooseStalled(user);
        await user.click(resumeButton());
        await waitFor(() => {
          expect(resumeButton()).toBeDisabled();
        });
        expect(document.activeElement).toBe(document.body);
        open();
        const alert = await findRefusal();
        await waitFor(() => {
          expect(resumeButton()).toHaveFocus();
        });

        await user.click(within(alert).getByRole('button', { name: 'Fechar aviso' }));
        expect(queryRefusal()).toBeNull();
        await waitFor(() => {
          expect(resumeButton()).toHaveFocus();
        });
      } finally {
        stop();
      }
    });

    it('choosing another profile takes the message away; it does not come back', async () => {
      server.use(
        http.post(COPY_URL, () => HttpResponse.json({ message: BUSY }, { status: 503 }), {
          once: true,
        }),
      );
      const { user } = await openRequirements('examiner');
      await chooseStalled(user);
      await user.click(resumeButton());
      await findRefusal();
      await user.selectOptions(profileSelect(), 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      expect(queryRefusal()).toBeNull();
      await user.selectOptions(profileSelect(), STALLED_OPTION);
      await within(profileState()).findByText('Cópia parada');
      expect(queryRefusal()).toBeNull();
    });
  });

  it('on screen, the button sits on the line of the state, between the seal and the reason', async () => {
    await loadStyles();
    const { user } = await openRequirements('examiner');
    await chooseStalled(user);
    const state = profileState();
    const row = state.parentElement;
    if (!row) throw new Error('sem a linha do estado');
    const [seal, reason] = Array.from(state.children);
    if (!seal || !reason) throw new Error('sem o selo ou o motivo');
    expect(seal).toHaveTextContent('Cópia parada');
    expect(reason).toHaveTextContent(COPYING_LOCK);
    const styles = await Styles.now();
    const css = (element: Element, prop: string) => {
      const winner = styles.declared(element, [prop]);
      return winner === null ? null : styles.resolve(element, winner.value);
    };
    // A wrapping row, in which the description lends its seal and reason (no box of its own).
    expect([css(row, 'display'), css(row, 'flex-wrap')]).toEqual(['flex', 'wrap']);
    expect(css(state, 'display')).toBe('contents');
    // The label and the select a line each; then the seal, the button and the reason.
    expect(css(screen.getByText('Perfil de requisitos'), 'flex')).toBe('0 0 100%');
    expect([css(seal, 'order'), css(resumeButton(), 'order'), css(reason, 'order')]).toEqual([
      '1',
      '2',
      '3',
    ]);
    expect(css(resumeButton(), 'flex')).toBe('none');
  });

  it('rn017 on the phone (390 px): the button beside the seal, and it works', async () => {
    setViewportWidth(390);
    const { user } = await renderApp({ route: paths.requirements, signedInAs: 'examiner' });
    await screen.findByRole('list', { name: 'Requisitos' });
    await chooseStalled(user);
    expect(resumeButton().parentElement).toBe(profileState().parentElement);
    await user.click(resumeButton());
    expect(
      await screen.findByText('Cópia do perfil “Perfil de verão” retomada.'),
    ).toBeInTheDocument();
    expect(within(profileState()).getByText(/^Copiando…/)).toBeInTheDocument();
  });
});

describe('the end of a copy: the list reloads at once and once more ~2 s later (#144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The items of "Perfil de verão" in a belt, as the API lists them (sheet order). */
  function summerItems(belt: string): Requirement[] {
    return db.requirements
      .filter((item) => item.profile_id === SUMMER && item.belt_id === belt)
      .sort((a, b) => a.sort_order - b.sort_order);
  }

  /**
   * The copy of "Perfil de verão" ends on the server, and the first read of its items in Marrom
   * after the end still lacks the last one (the index is eventually consistent). That read is
   * recorded in `reads` too: this handler answers before `recordSummerLists` would see it.
   */
  function endWithALateItem(reads: string[]) {
    finishCopy();
    const belt = beltId('Marrom');
    const lastId = summerItems(belt).at(-1)?.id;
    let late = true;
    server.use(
      http.get(REQUIREMENTS_URL, ({ request }) => {
        const params = new URL(request.url).searchParams;
        if (!late || params.get('profile_id') !== SUMMER || params.get('belt_id') !== belt) {
          return undefined;
        }
        late = false;
        reads.push(belt);
        return HttpResponse.json(summerItems(belt).filter((item) => item.id !== lastId));
      }),
    );
  }

  /** "Perfil de verão", copying, on Marrom: a belt its copy has not reached yet. */
  async function showSummerCopying(user: UserEvent) {
    await waitFor(() => {
      expect(profileOptions()).toContain('Perfil de verão (copiando)');
    });
    await user.selectOptions(profileSelect(), 'Perfil de verão (copiando)');
    await within(profileState()).findByText(/^Copiando…/);
    await user.selectOptions(beltFilter(), 'Marrom');
    expect(
      await screen.findByText('Nenhum item copiado nesta faixa até agora.'),
    ).toBeInTheDocument();
  }

  /**
   * The reread finds the copy ended: the notice, and the first read of the list after it, landed
   * (`rows` on the screen).
   */
  async function seeTheEnd(reads: readonly string[], before: number, rows: number) {
    passTime(PROFILE_REREAD_MS);
    await screen.findByText('Cópia do perfil “Perfil de verão” concluída.');
    await waitFor(() => {
      expect(reads).toHaveLength(before + 1);
    });
    await waitFor(() => {
      expect(rowDescriptions()).toHaveLength(rows);
    });
  }

  it('rn017 the second read, 2 s after the first, brings the items the first one lacked; only one', async () => {
    holdClock();
    const reads = recordSummerLists();
    const { user } = await openRequirements('examiner');
    await showSummerCopying(user);
    const before = reads.length;
    endWithALateItem(reads);

    // The first read after the end: one item short.
    await seeTheEnd(reads, before, 6);
    expect(COPY_END_SECOND_READ_MS).toBe(2000);
    passTime(1999);
    expect(reads).toHaveLength(before + 1);
    passTime(1);
    await waitFor(() => {
      expect(reads).toHaveLength(before + 2);
    });
    await waitFor(() => {
      expect(rowDescriptions()).toHaveLength(7);
    });
    expect(reads.slice(before)).toEqual([beltId('Marrom'), beltId('Marrom')]);
    // Only one: nothing more while the screen stays.
    passTime(30_000);
    expect(reads).toHaveLength(before + 2);
    // Quietly: no notice of its own, the focus stays where the user had it.
    expect(beltFilter()).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('is cancelled once another profile is shown', async () => {
    holdClock();
    const reads = recordSummerLists();
    const { user } = await openRequirements('examiner');
    await showSummerCopying(user);
    const before = reads.length;
    endWithALateItem(reads);
    await seeTheEnd(reads, before, 6);

    await user.selectOptions(profileSelect(), 'Perfil do Sensei');
    await screen.findByRole('button', { name: 'Novo requisito' });
    passTime(10_000);
    expect(reads).toHaveLength(before + 1);
  });

  it('is cancelled once the screen leaves', async () => {
    holdClock();
    const reads = recordSummerLists();
    const { user, router } = await openRequirements('examiner');
    await showSummerCopying(user);
    const before = reads.length;
    endWithALateItem(reads);
    await seeTheEnd(reads, before, 6);

    await act(async () => {
      await router.navigate(paths.events);
    });
    await screen.findByRole('heading', { level: 1, name: 'Eventos' });
    passTime(10_000);
    expect(reads).toHaveLength(before + 1);
  });

  it('a list read long after the end is not read again', async () => {
    holdClock();
    const reads = recordSummerLists();
    const { user, queryClient } = await openRequirements('examiner');
    await showSummerCopying(user);
    const before = reads.length;
    finishCopy();
    await seeTheEnd(reads, before, 7);
    // The second read: the first one could not know it had everything.
    passTime(COPY_END_SECOND_READ_MS);
    const settled = before + 2;
    await until(() => {
      expect(reads).toHaveLength(settled);
      expect(queryClient.isFetching()).toBe(0);
    });
    passTime(10_000);
    // Another belt, last read before the end and read again 12 s after it: once. Its list
    // (cached, the same 6 items) is on the screen at once, so only the read itself says it
    // landed.
    await user.selectOptions(beltFilter(), 'Branca/Cinza');
    await until(() => {
      expect(reads).toHaveLength(settled + 1);
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(rowDescriptions()).toHaveLength(6);
    passTime(10_000);
    expect(reads).toHaveLength(settled + 1);
  });
});
