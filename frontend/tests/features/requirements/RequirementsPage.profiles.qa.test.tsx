/**
 * qa-frontend da etapa 4a do #144 (seletor de perfil na tela de Requisitos, § 6.5, § 6.7,
 * RN017): corridas (lista do perfil anterior em voo, releitura que chega depois da troca de
 * perfil, perfil excluído com o diálogo aberto, "Tentar de novo" que encontra o perfil
 * excluído), troca de usuário na mesma sessão, aba escondida, fim da cópia percebido pela lista
 * de perfis, contrato (`profile_id` nunca no PUT; cópia sem progresso), teclado e larguras.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../../src/api/queries';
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
import { setViewportHeight, setViewportWidth } from '../../viewport';
import {
  REQUIREMENTS_URL,
  beltFilter,
  kindFilter,
  openRequirements,
  recordRequests,
  replaceText,
  rowDescriptions,
  writes,
} from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const MAIN_LOCK = 'Somente leitura: só o administrador master altera o perfil principal.';
const COPYING_LOCK = 'Somente leitura até o fim da cópia.';
const NOT_FOUND = 'Perfil de requisitos não encontrado';
/** The seal of the copy going on, whatever its progress (a reread may already have moved it). */
const COPYING_SEAL = /^Copiando… \(\d+ de \d+\)$/;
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

function deleteProfile(id: string) {
  db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== id);
  db.requirements = db.requirements.filter((item) => item.profile_id !== id);
}

/** The background copy of "Perfil de verão" ends: every item is there and it is READY. */
function finishCopy() {
  const id = MOCK_PROFILE_IDS.copying;
  const present = new Set(db.requirements.filter((i) => i.profile_id === id).map((i) => i.id));
  for (const item of mockRequirements) {
    const copy = mockCopyOf(item, id);
    if (!present.has(copy.id)) db.requirements.push(copy);
  }
  const profile = stored(id);
  profile.status = 'READY';
  profile.copied_items = TOTAL;
  profile.total_items = TOTAL;
}

function windowRefocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

function passTime(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function actionButtons(): HTMLElement[] {
  return screen.queryAllByRole('button', { name: /^(Editar|Excluir) / });
}

/**
 * Chooses a profile once the select offers it: the table of the main profile may come before
 * the list of profiles (a loaded machine), and the select then has only "Principal".
 */
async function choose(user: UserEvent, label: string) {
  await waitFor(() => {
    expect(profileOptions()).toContain(label);
  });
  await user.selectOptions(profileSelect(), label);
}

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: 'Requisitos' });
}

/** A gate the handler waits on; `open()` lets it go. */
function gate() {
  let open: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { closed, open };
}

/** A few rounds of the event loop, for late answers to land and be rendered. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

describe('qa #144 4a: perfis na tela de Requisitos', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('corridas', () => {
    it('lista do perfil anterior em voo: a do perfil escolhido depois fica, sem aviso', async () => {
      const held = gate();
      server.use(
        http.get(REQUIREMENTS_URL, async ({ request }) => {
          if (new URL(request.url).searchParams.get('profile_id') === MOCK_PROFILE_IDS.ready) {
            await held.closed;
          }
          return undefined;
        }),
      );
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      expect(await screen.findByText('Carregando requisitos…')).toBeInTheDocument();
      await choose(user, 'Principal');
      await screen.findByRole('table', { name: 'Requisitos' });
      held.open();
      await settle();
      expect(profileSelect()).toHaveValue('main');
      expect(rowDescriptions()[0]).toBe(BRANCA_CINZA_FIRST);
      expect(actionButtons()).toEqual([]);
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('404 da lista de um perfil já deixado: some do seletor, sem aviso nem troca do perfil mostrado', async () => {
      const held = gate();
      server.use(
        http.get(REQUIREMENTS_URL, async ({ request }) => {
          if (new URL(request.url).searchParams.get('profile_id') === MOCK_PROFILE_IDS.ready) {
            await held.closed;
          }
          return undefined;
        }),
      );
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await screen.findByText('Carregando requisitos…');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(COPYING_SEAL);
      deleteProfile(MOCK_PROFILE_IDS.ready);
      held.open();
      await waitFor(() => {
        expect(profileOptions()).toEqual(['Principal', 'Perfil de verão (copiando)']);
      });
      expect(profileSelect()).toHaveValue(MOCK_PROFILE_IDS.copying);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('releitura que chega depois de trocar de perfil com a cópia terminada: sem aviso no outro perfil; a volta mostra a lista inteira', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const held = gate();
      server.use(
        http.get(`${PROFILES_URL}/:id`, async () => {
          await held.closed;
          return undefined;
        }),
      );
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(COPYING_SEAL);
      await user.selectOptions(beltFilter(), 'Marrom');
      await screen.findByText('Nenhum item copiado nesta faixa até agora.');
      passTime(PROFILE_REREAD_MS);
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      finishCopy();
      held.open();
      await waitFor(() => {
        expect(profileOptions()).toContain('Perfil de verão');
      });
      await settle();
      expect(screen.queryByText(/^Cópia do perfil/)).not.toBeInTheDocument();
      expect(profileSelect()).toHaveValue(MOCK_PROFILE_IDS.ready);

      await choose(user, 'Perfil de verão');
      // Marrom, which the copy had not reached: the list read again, whole.
      await waitFor(() => {
        expect(rowDescriptions()).toHaveLength(7);
      });
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
      expect(document.querySelector('[data-profile-state]')).toBeNull();
    });

    it('releitura 404 que chega depois de trocar de perfil: o perfil some do seletor, sem aviso', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const held = gate();
      server.use(
        http.get(`${PROFILES_URL}/:id`, async () => {
          await held.closed;
          return undefined;
        }),
      );
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(COPYING_SEAL);
      passTime(PROFILE_REREAD_MS);
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });
      deleteProfile(MOCK_PROFILE_IDS.copying);
      held.open();
      await waitFor(() => {
        expect(profileOptions()).toEqual(['Principal', 'Perfil do Sensei']);
      });
      expect(profileSelect()).toHaveValue(MOCK_PROFILE_IDS.ready);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(actionButtons().length).toBeGreaterThan(0);
    });

    it('perfil excluído com "Novo requisito" aberto: a tela volta ao principal; o envio mostra o 404 e fechar leva o foco ao título', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await user.click(await screen.findByRole('button', { name: 'Novo requisito' }));
      const dialog = await screen.findByRole('dialog', { name: 'Novo requisito' });
      deleteProfile(MOCK_PROFILE_IDS.ready);
      windowRefocus();
      await waitFor(() => {
        const select = screen.getByLabelText('Perfil de requisitos', { selector: 'select' });
        expect(select).toHaveValue('main');
      });
      // The dialog stays, still about the profile it was opened on.
      expect(dialog).toBeInTheDocument();
      const requests = recordRequests();
      await user.selectOptions(within(dialog).getByRole('combobox', { name: /^Tipo/ }), 'Teórico');
      await replaceText(
        user,
        within(dialog).getByRole('textbox', { name: /^Categoria/ }),
        'Vocabulário',
      );
      await replaceText(user, within(dialog).getByRole('textbox', { name: /^Descrição/ }), 'Rei');
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(NOT_FOUND);
      expect(writes(requests)[0]?.body?.profile_id).toBe(MOCK_PROFILE_IDS.ready);
      expect(db.requirements.some((item) => item.description === 'Rei')).toBe(false);

      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });
      expect(profileSelect()).toHaveValue('main');
    });

    it('"Tentar de novo" da lista que encontra o perfil excluído: volta ao principal com o foco no título', async () => {
      let fail = true;
      server.use(
        http.get(REQUIREMENTS_URL, ({ request }) =>
          fail && new URL(request.url).searchParams.get('profile_id') === MOCK_PROFILE_IDS.ready
            ? HttpResponse.json(
                { message: 'Sistema ocupado no momento. Tente de novo em instantes.' },
                { status: 503 },
              )
            : undefined,
        ),
      );
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível carregar os requisitos');
      fail = false;
      deleteProfile(MOCK_PROFILE_IDS.ready);
      await user.click(within(alert).getByRole('button', { name: 'Tentar de novo' }));
      await waitFor(() => {
        expect(profileSelect()).toHaveValue('main');
      });
      expect(await screen.findByRole('alert')).toHaveTextContent(NOT_FOUND);
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });
    });
  });

  describe('fim da cópia', () => {
    it('percebido pela lista de perfis (janela volta ao foco): aviso, lista inteira e ações', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(COPYING_SEAL);
      await user.selectOptions(beltFilter(), 'Marrom');
      await screen.findByText('Nenhum item copiado nesta faixa até agora.');
      finishCopy();
      windowRefocus();
      expect(
        await screen.findByText('Cópia do perfil “Perfil de verão” concluída.'),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(rowDescriptions()).toHaveLength(7);
      });
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
    });

    it('depois do fim, "Novo requisito" grava no perfil copiado', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(COPYING_SEAL);
      finishCopy();
      windowRefocus();
      await user.click(await screen.findByRole('button', { name: 'Novo requisito' }));
      const dialog = await screen.findByRole('dialog', { name: 'Novo requisito' });
      const requests = recordRequests();
      await user.selectOptions(within(dialog).getByRole('combobox', { name: /^Tipo/ }), 'Teórico');
      await replaceText(
        user,
        within(dialog).getByRole('textbox', { name: /^Categoria/ }),
        'Vocabulário',
      );
      await replaceText(user, within(dialog).getByRole('textbox', { name: /^Descrição/ }), 'Rei');
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      expect(await screen.findByText('Requisito criado.')).toBeInTheDocument();
      expect(writes(requests)[0]?.body?.profile_id).toBe(MOCK_PROFILE_IDS.copying);
    });

    it('não relê com a aba escondida; relê quando ela volta', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const reads: string[] = [];
      server.use(
        http.get(`${PROFILES_URL}/:id`, ({ params }) => {
          reads.push(String(params.id));
          return undefined;
        }),
      );
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil de verão (copiando)');
      await within(profileState()).findByText(COPYING_SEAL);
      act(() => {
        focusManager.setFocused(false);
      });
      passTime(30000);
      expect(reads).toEqual([]);
      act(() => {
        focusManager.setFocused(true);
      });
      passTime(PROFILE_REREAD_MS);
      await waitFor(() => {
        expect(reads.length).toBeGreaterThan(0);
      });
    });

    it('cópia ainda sem progresso: "Copiando…", lido com o seletor', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const copying = stored(MOCK_PROFILE_IDS.copying);
      copying.copied_items = null;
      copying.total_items = null;
      // The copy has not started: its rereads still have no progress.
      server.use(http.get(`${PROFILES_URL}/:id`, () => HttpResponse.json({ ...copying })));
      const { user } = await openRequirements('master');
      await waitFor(() => {
        expect(profileOptions()).toContain('Perfil de verão (copiando)');
      });
      await choose(user, 'Perfil de verão (copiando)');
      expect(await within(profileState()).findByText('Copiando…')).toBeInTheDocument();
      expect(profileSelect()).toHaveAccessibleDescription(`Copiando… ${COPYING_LOCK}`);
    });
  });

  describe('contrato', () => {
    it('rn017 o PUT de um item de outro perfil não leva profile_id; o DELETE não toca o principal', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      const requests = recordRequests();
      await user.click(await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      expect(await screen.findByText('Requisito salvo.')).toBeInTheDocument();
      const put = writes(requests).find((request) => request.method === 'PUT');
      expect(put?.body).toBeDefined();
      expect(put?.body).not.toHaveProperty('profile_id');

      // As a user: the row is reached once "Editar requisito" is gone (while it fades out, its
      // overlay covers the page and the focus stays in it). Without this wait, the dialog still
      // fading out could be taken for the confirmation.
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'Editar requisito' })).not.toBeInTheDocument();
      });
      await user.click(screen.getByRole('button', { name: `Excluir ${BRANCA_CINZA_FIRST}` }));
      const confirm = await screen.findByRole('dialog', { name: 'Excluir requisito' });
      await user.click(within(confirm).getByRole('button', { name: 'Excluir' }));
      expect(await screen.findByText('Requisito excluído.')).toBeInTheDocument();
      const mainItem = db.requirements.find(
        (item) => item.description === BRANCA_CINZA_FIRST && item.profile_id === 'main',
      );
      expect(mainItem).toBeDefined();
    });
  });

  describe('troca de usuário na mesma sessão', () => {
    it('rn017 o master escolhe outro perfil e sai; o examinador que entra vê o principal só para leitura', async () => {
      const { user, router } = await renderApp({ route: paths.requirements, signedInAs: 'master' });
      await screen.findByRole('table', { name: 'Requisitos' });
      await waitFor(() => {
        expect(profileOptions()).toHaveLength(3);
      });
      await choose(user, 'Perfil do Sensei');
      await screen.findByRole('button', { name: 'Novo requisito' });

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
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
      expect(actionButtons()).toEqual([]);
    });
  });

  describe('teclado e larguras (§ 6.7)', () => {
    it('Tab a partir do título: perfil, faixa e tipo, nessa ordem (examinador)', async () => {
      const { user } = await openRequirements('examiner');
      act(() => {
        title().focus();
      });
      await user.tab();
      expect(profileSelect()).toHaveFocus();
      await user.tab();
      expect(beltFilter()).toHaveFocus();
      await user.tab();
      expect(kindFilter()).toHaveFocus();
    });

    it('celular deitado (844 × 390): tabela, seletor, selo e cadeado', async () => {
      setViewportWidth(844);
      setViewportHeight(390);
      await openRequirements('examiner');
      expect(profileSelect()).toHaveValue('main');
      expect(within(profileState()).getByText('Principal')).toBeInTheDocument();
      expect(within(profileState()).getByText(MAIN_LOCK)).toBeInTheDocument();
      expect(screen.getByRole('table', { name: 'Requisitos' })).toBeInTheDocument();
    });

    it('zoom de 200% (640 px): cartões, e o perfil pronto mantém as ações', async () => {
      setViewportWidth(640);
      const { user } = await renderApp({ route: paths.requirements, signedInAs: 'examiner' });
      await screen.findByRole('list', { name: 'Requisitos' });
      await waitFor(() => {
        expect(profileOptions()).toHaveLength(3);
      });
      await choose(user, 'Perfil do Sensei');
      const edit = await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` });
      expect(edit.closest('li')).not.toBeNull();
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
    });
  });
});
