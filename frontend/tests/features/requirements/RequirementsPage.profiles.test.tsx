/**
 * The requirement profiles on the requirements screen (§ 6.5, RN017, #144, step 4a): the select
 * (the main profile by default, with the "Principal" seal), the main profile read only with a
 * lock for who is not the admin master, the items of a ready profile open to any examiner, a
 * copy going on ("Copiando… (N de M)", read again every 5 s), a stalled copy, a deletion going
 * on or stalled, and a chosen profile that went away (back to the main one, with the message).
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
  mockRequirements,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import {
  beltFilter,
  beltId,
  openRequirements,
  recordRequests,
  replaceText,
  rowDescriptions,
  tableRows,
  writes,
} from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const MAIN_LOCK = 'Somente leitura: só o administrador master altera o perfil principal.';
const COPYING_LOCK = 'Somente leitura até o fim da cópia.';
const DELETING_LOCK = 'Somente leitura: o perfil está sendo excluído.';
const BRANCA_CINZA_FIRST = 'Demonstrar saudação em pé';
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

/** The seal and the lock of the shown profile, beside the select. */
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

/** Ids of every `GET /requirement-profiles/{id}` (the reread), letting the mock answer. */
function recordProfileReads(): string[] {
  const reads: string[] = [];
  server.use(
    http.get(`${PROFILES_URL}/:id`, ({ params }) => {
      reads.push(String(params.id));
      return undefined;
    }),
  );
  return reads;
}

/** The window gets the focus back: TanStack reloads what is on the screen (§ 6.4). */
function windowRefocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

/**
 * The clock of the reread, moved only by `passTime`: the intervals, `Date`, which tells how old
 * the profile on the screen is (shown again after more than 5 s, it is read again at once), and
 * `performance`, the clock of what the session did a moment ago (`profileClock`). The rest of the
 * time (the answers, the transitions) stays real, so a slow machine never makes a reread come
 * before the test says so.
 */
function holdClock() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
}

/** The held clock moves (`holdClock`). */
function passTime(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function actionButtons(): HTMLElement[] {
  return screen.queryAllByRole('button', { name: /^(Editar|Excluir) / });
}

async function choose(user: UserEvent, label: string) {
  await user.selectOptions(profileSelect(), label);
}

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: 'Requisitos' });
}

describe('requirement profiles on the requirements screen (§ 6.5, #144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('the select', () => {
    it('rn017 opens on the main profile, with the "Principal" seal, and lists the others in the order of the API', async () => {
      await openRequirements('examiner');
      await waitFor(() => {
        expect(profileOptions()).toEqual([
          'Principal',
          'Perfil de verão (copiando)',
          'Perfil do Sensei',
        ]);
      });
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText('Principal')).toBeInTheDocument();
    });

    it('keeps the order the API sends, never its own', async () => {
      const shuffled = [
        MAIN_PROFILE,
        stored(MOCK_PROFILE_IDS.ready),
        stored(MOCK_PROFILE_IDS.copying),
      ];
      server.use(http.get(PROFILES_URL, () => HttpResponse.json(shuffled)));
      await openRequirements('examiner');
      await waitFor(() => {
        expect(profileOptions()).toEqual([
          'Principal',
          'Perfil do Sensei',
          'Perfil de verão (copiando)',
        ]);
      });
    });

    it('rn017 asks the API for the items of the chosen profile, with its own list', async () => {
      const requests = recordRequests();
      const { user } = await openRequirements('examiner');
      const first = new URL(requests[0]?.url ?? '').searchParams;
      expect(first.get('profile_id')).toBe('main');
      expect(first.get('belt_id')).toBe(beltId('Branca/Cinza'));

      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      const last = new URL(requests.at(-1)?.url ?? '').searchParams;
      expect(last.get('profile_id')).toBe(MOCK_PROFILE_IDS.ready);
      expect(last.get('belt_id')).toBe(beltId('Branca/Cinza'));
      expect(rowDescriptions()[0]).toBe(BRANCA_CINZA_FIRST);
      // A ready profile that is not the main one has no seal nor lock.
      expect(document.querySelector('[data-profile-state]')).toBeNull();
      expect(profileSelect()).toHaveFocus();

      // Back to the main one: its own list, read before, comes back.
      await choose(user, 'Principal');
      expect(await within(profileState()).findByText('Principal')).toBeInTheDocument();
      expect(new URL(requests.at(-1)?.url ?? '').searchParams.get('profile_id')).toBe('main');
    });

    it('while the profiles load, the main profile is shown and its list does not wait', async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(PROFILES_URL, async () => {
          await held;
          return undefined;
        }),
      );
      await openRequirements('master');
      expect(profileOptions()).toEqual(['Principal']);
      expect(rowDescriptions()[0]).toBe(BRANCA_CINZA_FIRST);
      release();
      await waitFor(() => {
        expect(profileOptions()).toHaveLength(3);
      });
    });

    it('a failed load of the profiles keeps the main list, with "Tentar de novo" under the select', async () => {
      let fail = true;
      server.use(
        http.get(PROFILES_URL, () =>
          fail
            ? HttpResponse.json(
                { message: 'Sistema ocupado no momento. Tente de novo em instantes.' },
                { status: 503 },
              )
            : undefined,
        ),
      );
      const { user } = await openRequirements('master');
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível carregar os perfis de requisitos');
      expect(alert).toHaveTextContent('Sistema ocupado no momento. Tente de novo em instantes.');
      expect(profileOptions()).toEqual(['Principal']);
      expect(rowDescriptions()).toHaveLength(6);
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();

      fail = false;
      await user.click(within(alert).getByRole('button', { name: 'Tentar de novo' }));
      await waitFor(() => {
        expect(profileOptions()).toHaveLength(3);
      });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await waitFor(() => {
        expect(profileSelect()).toHaveFocus();
      });
    });
  });

  describe('who changes the items (RN017)', () => {
    it('rn017 for an examiner who is not the master, the main profile is read only, with the lock', async () => {
      await openRequirements('examiner');
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      // The seal and the lock are the select's description: said with it (§ 6.7).
      expect(profileSelect()).toHaveAccessibleDescription(`Principal ${MAIN_LOCK}`);
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
      expect(actionButtons()).toEqual([]);
      // No "Ações" column either: the row is the item, read only.
      expect(screen.queryByRole('columnheader', { name: 'Ações' })).not.toBeInTheDocument();
      expect(tableRows()[0]).toEqual([
        '1',
        'Prático',
        'Fundamentos',
        BRANCA_CINZA_FIRST,
        'Ritsurei',
      ]);
    });

    it('rn017 the master sees "Novo requisito", "Editar" and "Excluir" on the main profile, with no lock', async () => {
      await openRequirements('master');
      expect(within(profileState()).getByText('Principal')).toBeInTheDocument();
      expect(screen.queryByText(MAIN_LOCK)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: `Excluir ${BRANCA_CINZA_FIRST}` }),
      ).toBeInTheDocument();
    });

    it('rn017 any examiner changes the items of a ready profile; the POST carries its profile_id', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      expect(screen.queryByText(MAIN_LOCK)).not.toBeInTheDocument();
      expect(actionButtons()).toHaveLength(12);

      const requests = recordRequests();
      await user.click(screen.getByRole('button', { name: 'Novo requisito' }));
      const dialog = await screen.findByRole('dialog', { name: 'Novo requisito' });
      await user.selectOptions(within(dialog).getByRole('combobox', { name: /^Tipo/ }), 'Teórico');
      await replaceText(
        user,
        within(dialog).getByRole('textbox', { name: /^Categoria/ }),
        'Vocabulário',
      );
      await replaceText(
        user,
        within(dialog).getByRole('textbox', { name: /^Descrição/ }),
        'Começar',
      );
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));

      expect(await screen.findByText('Requisito criado.')).toBeInTheDocument();
      expect(writes(requests)).toEqual([
        {
          method: 'POST',
          url: `${TEST_API_URL}/requirements`,
          body: {
            belt_id: beltId('Branca/Cinza'),
            kind: 'THEORY',
            category: 'Vocabulário',
            description: 'Começar',
            expected_answer: null,
            profile_id: MOCK_PROFILE_IDS.ready,
          },
        },
      ]);
      await waitFor(() => {
        expect(rowDescriptions().at(-1)).toBe('Começar');
      });
      // It went to the chosen profile only: the main one is as it was.
      const created = db.requirements.filter((item) => item.description === 'Começar');
      expect(created.map((item) => item.profile_id)).toEqual([MOCK_PROFILE_IDS.ready]);
    });

    it('rn017 the master creates on the main profile with profile_id main', async () => {
      const requests = recordRequests();
      const { user } = await openRequirements('master');
      await user.click(screen.getByRole('button', { name: 'Novo requisito' }));
      const dialog = await screen.findByRole('dialog', { name: 'Novo requisito' });
      await user.selectOptions(within(dialog).getByRole('combobox', { name: /^Tipo/ }), 'Teórico');
      await replaceText(
        user,
        within(dialog).getByRole('textbox', { name: /^Categoria/ }),
        'Vocabulário',
      );
      await replaceText(
        user,
        within(dialog).getByRole('textbox', { name: /^Descrição/ }),
        'Começar',
      );
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      expect(await screen.findByText('Requisito criado.')).toBeInTheDocument();
      expect(writes(requests)[0]?.body?.profile_id).toBe('main');
    });

    it('rn017 the 403 of the main profile shows the API message in the dialog', async () => {
      const message = 'Somente o administrador master altera o perfil principal de requisitos';
      server.use(
        http.put(`${TEST_API_URL}/requirements/:id`, () =>
          HttpResponse.json({ message }, { status: 403 }),
        ),
      );
      const { user } = await openRequirements('master');
      await user.click(screen.getByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Sem permissão');
      expect(alert).toHaveTextContent(message);
    });

    it('rn017 a profile that started being deleted (409 on the save) turns read only on the screen', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      stored(MOCK_PROFILE_IDS.ready).status = 'DELETING';

      await user.click(screen.getByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.',
      );
      // The profiles reload behind the dialog: the screen shows the deletion, read only.
      expect(await screen.findByText('Excluindo…')).toBeInTheDocument();
      expect(within(profileState()).getByText(DELETING_LOCK)).toBeInTheDocument();
      expect(actionButtons()).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
    });
  });

  describe('a copy going on', () => {
    it('rn017 shows "Copiando… (N de M)", read only, reads the profile again every 5 s and reloads the list when it ends', async () => {
      holdClock();
      const reads = recordProfileReads();
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil de verão (copiando)');

      expect(
        await within(profileState()).findByText(`Copiando… (8 de ${TOTAL})`),
      ).toBeInTheDocument();
      expect(within(profileState()).getByText(COPYING_LOCK)).toBeInTheDocument();
      // What was copied so far, read only.
      await waitFor(() => {
        expect(rowDescriptions()).toHaveLength(6);
      });
      expect(actionButtons()).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();

      // A belt the copy has not reached yet says so.
      await user.selectOptions(beltFilter(), 'Marrom');
      expect(
        await screen.findByText('Nenhum item copiado nesta faixa até agora.'),
      ).toBeInTheDocument();

      expect(PROFILE_REREAD_MS).toBe(5000);
      passTime(4999);
      expect(reads).toEqual([]);
      passTime(1);
      expect(
        await within(profileState()).findByText(`Copiando… (16 de ${TOTAL})`),
      ).toBeInTheDocument();
      expect(reads).toEqual([MOCK_PROFILE_IDS.copying]);
      // The list is read again only at the end of the copy.
      expect(screen.getByText('Nenhum item copiado nesta faixa até agora.')).toBeInTheDocument();

      passTime(5000);
      // The copy ended: the list reloads whole, the items may be changed, and it is announced.
      const notice = await screen.findByText('Cópia do perfil “Perfil de verão” concluída.');
      expect(notice.closest('[role="status"]')).not.toBeNull();
      await waitFor(() => {
        expect(rowDescriptions()).toHaveLength(7);
      });
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
      expect(actionButtons()).toHaveLength(14);
      expect(document.querySelector('[data-profile-state]')).toBeNull();
      expect(profileOptions()).toContain('Perfil de verão');
      // The focus stayed where the user had it.
      expect(beltFilter()).toHaveFocus();

      // Ready: no more rereads.
      passTime(30000);
      expect(reads).toHaveLength(2);
    });

    it('stops reading the profile again when another profile is chosen or the screen goes', async () => {
      holdClock();
      const reads = recordProfileReads();
      const { user, router } = await openRequirements('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(`Copiando… (8 de ${TOTAL})`);
      await choose(user, 'Principal');
      await within(profileState()).findByText('Principal');
      passTime(20000);
      expect(reads).toEqual([]);

      // Chosen again 20 s later: the progress on the screen is old, so it is read again at once.
      await choose(user, 'Perfil de verão (copiando)');
      expect(
        await within(profileState()).findByText(`Copiando… (16 de ${TOTAL})`),
      ).toBeInTheDocument();
      expect(reads).toEqual([MOCK_PROFILE_IDS.copying]);
      await act(async () => {
        await router.navigate('/eventos');
      });
      passTime(20000);
      expect(reads).toEqual([MOCK_PROFILE_IDS.copying]);
    });

    it('rn017 a stalled copy shows "Cópia parada", read only, and is not read again', async () => {
      holdClock();
      stored(MOCK_PROFILE_IDS.copying).copy_stalled = true;
      const reads = recordProfileReads();
      const { user } = await openRequirements('master');
      await waitFor(() => {
        expect(profileOptions()).toContain('Perfil de verão (cópia parada)');
      });
      await choose(user, 'Perfil de verão (cópia parada)');
      expect(await within(profileState()).findByText('Cópia parada')).toBeInTheDocument();
      expect(within(profileState()).getByText(COPYING_LOCK)).toBeInTheDocument();
      await waitFor(() => {
        expect(rowDescriptions()).toHaveLength(6);
      });
      // The master too: nobody changes the items of a profile copying.
      expect(actionButtons()).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
      passTime(20000);
      expect(reads).toEqual([]);
    });
  });

  describe('a deletion going on', () => {
    it('rn017 shows "Excluindo…", read only for everyone, and "Exclusão parada" once it stalls', async () => {
      stored(MOCK_PROFILE_IDS.ready).status = 'DELETING';
      const { user } = await openRequirements('master');
      await waitFor(() => {
        expect(profileOptions()).toContain('Perfil do Sensei (excluindo)');
      });
      await choose(user, 'Perfil do Sensei (excluindo)');
      expect(await within(profileState()).findByText('Excluindo…')).toBeInTheDocument();
      expect(within(profileState()).getByText(DELETING_LOCK)).toBeInTheDocument();
      await waitFor(() => {
        expect(rowDescriptions()).toHaveLength(6);
      });
      expect(actionButtons()).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();

      stored(MOCK_PROFILE_IDS.ready).delete_stalled = true;
      windowRefocus();
      expect(await within(profileState()).findByText('Exclusão parada')).toBeInTheDocument();
      expect(within(profileState()).getByText(DELETING_LOCK)).toBeInTheDocument();
      expect(profileOptions()).toContain('Perfil do Sensei (exclusão parada)');
    });

    it('a ready profile that starts being deleted loses its buttons; a focus on one goes to the title', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      const edit = await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` });
      act(() => {
        edit.focus();
      });
      stored(MOCK_PROFILE_IDS.ready).status = 'DELETING';
      windowRefocus();
      await screen.findByText('Excluindo…');
      expect(actionButtons()).toEqual([]);
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });
    });
  });

  describe('a chosen profile that went away', () => {
    function deleteProfile(id: string) {
      db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== id);
      db.requirements = db.requirements.filter((item) => item.profile_id !== id);
    }

    it('rn017 the 404 of its list: back to the main profile, with the message', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      deleteProfile(MOCK_PROFILE_IDS.ready);

      await user.selectOptions(beltFilter(), 'Roxa');
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Perfil de requisitos não encontrado');
      expect(alert).toHaveTextContent(
        'O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.',
      );
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      await waitFor(() => {
        expect(rowDescriptions()).toEqual(['Ogoshi', 'Koshi guruma', 'Professor']);
      });
      // The profile left the select, and the focus stayed on the belt filter.
      await waitFor(() => {
        expect(profileOptions()).toEqual(['Principal', 'Perfil de verão (copiando)']);
      });
      expect(beltFilter()).toHaveFocus();
    });

    it('rn017 the 404 of its reread while it copies: back to the main profile, with the message', async () => {
      holdClock();
      const { user } = await openRequirements('master');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(`Copiando… (8 de ${TOTAL})`);
      deleteProfile(MOCK_PROFILE_IDS.copying);

      passTime(PROFILE_REREAD_MS);
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Perfil de requisitos não encontrado',
      );
      expect(profileSelect()).toHaveValue('main');
      await within(profileState()).findByText('Principal');
      expect(await screen.findByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
    });

    it('gone from the reloaded profiles while the focus was on its list: the focus goes to the title', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      const edit = await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` });
      act(() => {
        edit.focus();
      });
      deleteProfile(MOCK_PROFILE_IDS.ready);
      windowRefocus();

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Perfil de requisitos não encontrado',
      );
      expect(profileSelect()).toHaveValue('main');
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });
      expect(document.activeElement).not.toBe(document.body);
    });

    it('stays on the main profile even if a late list still brings the profile back', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      // Only its items answer 404; the list of profiles still has it. Its reload after the 404 is
      // held until the screen went back to the main one, so it lands late (with a mock answering
      // at once, it could land before the screen draws the profile gone).
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(`${TEST_API_URL}/requirements`, ({ request }) =>
          new URL(request.url).searchParams.get('profile_id') === MOCK_PROFILE_IDS.ready
            ? HttpResponse.json({ message: 'Perfil de requisitos não encontrado' }, { status: 404 })
            : undefined,
        ),
        http.get(PROFILES_URL, async () => {
          await held;
          return undefined;
        }),
      );
      await user.selectOptions(beltFilter(), 'Roxa');
      await waitFor(() => {
        expect(profileSelect()).toHaveValue('main');
      });
      expect(screen.getByRole('alert')).toHaveTextContent(
        'O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.',
      );
      expect(profileOptions()).not.toContain('Perfil do Sensei');

      release();
      await waitFor(() => {
        expect(profileOptions()).toContain('Perfil do Sensei');
      });
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
    });

    it('closing the notice keeps the main profile, with the focus on the title', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      deleteProfile(MOCK_PROFILE_IDS.ready);
      await user.selectOptions(beltFilter(), 'Roxa');
      const alert = await screen.findByRole('alert');
      await user.click(within(alert).getByRole('button', { name: 'Fechar aviso' }));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(profileSelect()).toHaveValue('main');
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });
    });

    it('a notice about the profile that went away leaves with it; a focus on its close button goes to the title', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await user.click(await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      const notice = (await screen.findByText('Requisito salvo.')).closest<HTMLElement>(
        '[role="status"]',
      );
      if (!notice) throw new Error('sem o aviso');
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      act(() => {
        within(notice).getByRole('button', { name: 'Fechar aviso' }).focus();
      });

      deleteProfile(MOCK_PROFILE_IDS.ready);
      windowRefocus();
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Perfil de requisitos não encontrado',
      );
      expect(profileSelect()).toHaveValue('main');
      // The main profile is on the screen now: nothing was saved there.
      expect(screen.queryByText('Requisito salvo.')).not.toBeInTheDocument();
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });
    });

    it('choosing another profile takes the notice away', async () => {
      holdClock();
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      deleteProfile(MOCK_PROFILE_IDS.ready);
      await user.selectOptions(beltFilter(), 'Roxa');
      await screen.findByRole('alert');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(`Copiando… (8 de ${TOTAL})`);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('on the phone (390 px)', () => {
    it('rn017 the select, the seal and the lock stay, and the cards of a read-only list have no buttons', async () => {
      setViewportWidth(390);
      await openRequirementsOnPhone('examiner');
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText('Principal')).toBeInTheDocument();
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      const list = screen.getByRole('list', { name: 'Requisitos' });
      expect(within(list).getAllByRole('listitem')).toHaveLength(6);
      expect(within(list).queryAllByRole('button')).toEqual([]);
    });

    it('rn017 a ready profile gives each card its buttons back', async () => {
      setViewportWidth(390);
      const { user } = await openRequirementsOnPhone('examiner');
      await choose(user, 'Perfil do Sensei');
      const button = await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` });
      expect(button.closest('li')).not.toBeNull();
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
    });
  });
});

/** The screen on the phone: cards instead of the table. */
async function openRequirementsOnPhone(role: 'master' | 'examiner') {
  const result = await renderApp({ route: '/requisitos', signedInAs: role });
  await screen.findByRole('list', { name: 'Requisitos' });
  return result;
}
