/**
 * qa-frontend no reteste da etapa 4a do #144 (registro dos perfis vistos prontos, `readyProfiles`,
 * § 6.5, § 6.7, RN017): exclusão desfeita (cópia parada e perfil pronto), perfil excluído e
 * recriado com o mesmo nome (id novo), sessão que termina num 401 sem "Sair", lista atrasada com
 * progresso menor, perfil sumido com "Tentar de novo", PUT e DELETE de um item cujo perfil já não
 * existe e a resposta atrasada no celular (390 px).
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../../src/api/queries';
import { settleProfileRead } from '../../../src/api/readyProfiles';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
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
import { setViewportWidth } from '../../viewport';
import { REQUIREMENTS_URL, beltFilter, openRequirements, rowDescriptions } from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const COPYING_LOCK = 'Somente leitura até o fim da cópia.';
const DELETING_LOCK = 'Somente leitura: o perfil está sendo excluído.';
const NOT_FOUND = 'Perfil de requisitos não encontrado';
const GONE = 'O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.';
const DONE = 'Cópia do perfil “Perfil de verão” concluída.';
const BRANCA_CINZA_FIRST = 'Demonstrar saudação em pé';
const TOTAL = mockRequirements.length;
const SUMMER = MOCK_PROFILE_IDS.copying;
const SENSEI = MOCK_PROFILE_IDS.ready;
/** A profile created after "Perfil de verão" was deleted: same name, a new UUID. */
const SUMMER_AGAIN = '0b9c8d7e-6f5a-4b3c-9d2e-1f0a9b8c7d03';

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

/** The background copy of "Perfil de verão" ends: every item is there and it is READY. */
function finishCopy() {
  const present = new Set(db.requirements.filter((i) => i.profile_id === SUMMER).map((i) => i.id));
  for (const item of mockRequirements) {
    const copy = mockCopyOf(item, SUMMER);
    if (!present.has(copy.id)) db.requirements.push(copy);
  }
  Object.assign(stored(SUMMER), { status: 'READY', copied_items: TOTAL, total_items: TOTAL });
}

function windowRefocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

/**
 * The clock of the reread, moved only by `passTime` (the answers stay on real time), with
 * `performance`, the clock of the records of the profiles (`profileClock`).
 */
function holdClock() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] });
}

function passTime(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
}

async function choose(user: UserEvent, label: string) {
  await waitFor(() => {
    expect(profileOptions()).toContain(label);
  });
  await user.selectOptions(profileSelect(), label);
}

function title(): HTMLElement {
  return screen.getByRole('heading', { level: 1, name: 'Requisitos' });
}

function actionButtons(): HTMLElement[] {
  return screen.queryAllByRole('button', { name: /^(Editar|Excluir) / });
}

/** Every `GET /requirement-profiles/{id}`, letting the mock answer. */
function recordRereads(): string[] {
  const reads: string[] = [];
  server.use(
    http.get(`${PROFILES_URL}/:id`, ({ params }) => {
      reads.push(String(params.id));
      return undefined;
    }),
  );
  return reads;
}

/**
 * Holds the next `GET /requirement-profiles`: the server reads the profiles when asked
 * (`reached`), and the answer goes only on `open()`. Later reads answer at once.
 */
function holdNextList() {
  let open: () => void = () => undefined;
  let reach: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let held = false;
  server.use(
    http.get(PROFILES_URL, async () => {
      if (held) return undefined;
      held = true;
      const seen = db.requirementProfiles.map((profile) => ({ ...profile }));
      reach();
      await closed;
      return HttpResponse.json([
        { ...MAIN_PROFILE },
        ...seen.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
      ]);
    }),
  );
  return { open, reached };
}

describe('qa #144 4a (reteste): perfis vistos prontos', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  describe('exclusão desfeita', () => {
    it('rn017 de uma cópia parada: "Excluindo…" e de volta a "Cópia parada", só leitura, sem releitura', async () => {
      holdClock();
      stored(SUMMER).copy_stalled = true;
      const reads = recordRereads();
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil de verão (cópia parada)');
      expect(await within(profileState()).findByText('Cópia parada')).toBeInTheDocument();

      // Another examiner asks for the deletion: DELETING.
      Object.assign(stored(SUMMER), {
        status: 'DELETING',
        delete_updated_at: '2026-12-03T12:00:00+00:00',
        delete_stalled: false,
      });
      windowRefocus();
      expect(await within(profileState()).findByText('Excluindo…')).toBeInTheDocument();
      expect(within(profileState()).getByText(DELETING_LOCK)).toBeInTheDocument();
      expect(profileOptions()).toContain('Perfil de verão (excluindo)');

      // An event uses it: the deletion is undone, back to COPYING with the copy stalled.
      Object.assign(stored(SUMMER), { status: 'COPYING', delete_updated_at: null });
      windowRefocus();
      expect(await within(profileState()).findByText('Cópia parada')).toBeInTheDocument();
      expect(within(profileState()).getByText(COPYING_LOCK)).toBeInTheDocument();
      expect(profileSelect()).toHaveValue(SUMMER);
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
      passTime(PROFILE_REREAD_MS * 3);
      await settle();
      expect(reads).toEqual([]);
    });

    it('rn017 de um perfil pronto: sem ações durante a exclusão, as ações voltam com ele pronto', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      const edit = await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` });
      act(() => {
        edit.focus();
      });

      Object.assign(stored(SENSEI), {
        status: 'DELETING',
        delete_updated_at: '2026-12-03T12:00:00+00:00',
      });
      windowRefocus();
      // A ready profile has no state box: it comes with the deletion.
      await screen.findByText('Excluindo…');
      expect(within(profileState()).getByText('Excluindo…')).toBeInTheDocument();
      expect(within(profileState()).getByText(DELETING_LOCK)).toBeInTheDocument();
      expect(actionButtons()).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
      // The row button went away: the focus goes to the title (§ 6.7).
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });

      Object.assign(stored(SENSEI), { status: 'READY', delete_updated_at: null });
      windowRefocus();
      expect(
        await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` }),
      ).toBeInTheDocument();
      expect(document.querySelector('[data-profile-state]')).toBeNull();
      expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
      expect(profileSelect()).toHaveValue(SENSEI);
    });
  });

  it('rn017 perfil visto pronto, excluído e recriado com o mesmo nome (id novo): o novo aparece em cópia, só leitura', async () => {
    const { user } = await openRequirements('examiner');
    await choose(user, 'Perfil de verão (copiando)');
    await within(profileState()).findByText(/^Copiando… \(\d+ de \d+\)$/);
    finishCopy();
    windowRefocus();
    expect(await screen.findByText(DONE)).toBeInTheDocument();
    await screen.findByRole('button', { name: 'Novo requisito' });

    // Deleted by another examiner, and a new "Perfil de verão" created at once (copy just begun).
    const old = stored(SUMMER);
    db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== SUMMER);
    db.requirements = db.requirements.filter((item) => item.profile_id !== SUMMER);
    db.requirementProfiles.push({
      ...old,
      id: SUMMER_AGAIN,
      status: 'COPYING',
      copied_items: 0,
      total_items: TOTAL,
      copy_stalled: false,
      created_at: '2026-12-03T12:00:00+00:00',
      copy_updated_at: '2026-12-03T12:00:00+00:00',
    });
    windowRefocus();
    expect(await screen.findByRole('alert')).toHaveTextContent(GONE);
    expect(profileSelect()).toHaveValue('main');
    expect(screen.queryByText(DONE)).not.toBeInTheDocument();

    await choose(user, 'Perfil de verão (copiando)');
    expect(profileSelect()).toHaveValue(SUMMER_AGAIN);
    expect(
      await within(profileState()).findByText(/^Copiando… \(\d+ de 22\)$/),
    ).toBeInTheDocument();
    expect(within(profileState()).getByText(COPYING_LOCK)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Novo requisito' })).not.toBeInTheDocument();
    expect(actionButtons()).toEqual([]);
  });

  it('rn017 sessão que termina num 401 (sem "Sair"): o registro dos perfis vistos prontos é apagado', async () => {
    const { user, queryClient } = await renderApp({
      route: paths.requirements,
      signedInAs: 'examiner',
    });
    await screen.findByRole('table', { name: 'Requisitos' });
    await choose(user, 'Perfil de verão (copiando)');
    await within(profileState()).findByText(/^Copiando…/);
    finishCopy();
    windowRefocus();
    expect(await screen.findByText(DONE)).toBeInTheDocument();
    const copying: RequirementProfile = { ...stored(SUMMER), status: 'COPYING', copied_items: 8 };
    // Seen ready: a read still copying keeps it ready (no change to the record by this check).
    expect(settleProfileRead(queryClient, copying, undefined).status).toBe('READY');

    // The token expired: the next read answers 401 and the app ends the session.
    server.use(
      http.get(PROFILES_URL, () => HttpResponse.json({ message: 'Unauthorized' }, { status: 401 })),
    );
    windowRefocus();
    expect(await screen.findByRole('heading', { level: 1, name: 'Entrar' })).toBeInTheDocument();
    expect(settleProfileRead(queryClient, copying, undefined).status).toBe('COPYING');
  });

  it('(a) lista atrasada com progresso menor: o progresso recua até a releitura seguinte, e o fim é anunciado uma vez', async () => {
    holdClock();
    const { user } = await openRequirements('examiner');
    await choose(user, 'Perfil de verão (copiando)');
    expect(
      await within(profileState()).findByText(`Copiando… (8 de ${TOTAL})`),
    ).toBeInTheDocument();

    const held = holdNextList();
    windowRefocus();
    await act(async () => {
      await held.reached;
    });
    passTime(PROFILE_REREAD_MS);
    expect(
      await within(profileState()).findByText(`Copiando… (16 de ${TOTAL})`),
    ).toBeInTheDocument();

    held.open();
    // Accepted for the 4a: the older list puts back its progress for up to one interval.
    expect(
      await within(profileState()).findByText(`Copiando… (8 de ${TOTAL})`),
    ).toBeInTheDocument();
    passTime(PROFILE_REREAD_MS);
    expect(await screen.findByText(DONE)).toBeInTheDocument();
    await screen.findByRole('button', { name: 'Novo requisito' });
    passTime(PROFILE_REREAD_MS * 3);
    await settle();
    expect(screen.getAllByText(DONE)).toHaveLength(1);
    expect(document.querySelector('[data-profile-state]')).toBeNull();
  });

  it('(b) itens do perfil com 404 e a lista de perfis ainda com ele: "Tentar de novo" leva ao principal', async () => {
    const { user } = await openRequirements('examiner');
    await choose(user, 'Perfil do Sensei');
    await screen.findByRole('button', { name: 'Novo requisito' });
    // Only its items answer 404 (the list of profiles still has it, at once): whatever the order
    // the reload of the list and the render come in, the screen ends on the main profile or on
    // the error with "Tentar de novo", which then takes it to the main one.
    server.use(
      http.get(REQUIREMENTS_URL, ({ request }) =>
        new URL(request.url).searchParams.get('profile_id') === SENSEI
          ? HttpResponse.json({ message: NOT_FOUND }, { status: 404 })
          : undefined,
      ),
    );
    await user.selectOptions(beltFilter(), 'Roxa');
    await waitFor(() => {
      expect(
        profileSelect().value === 'main' ||
          screen.queryByRole('button', { name: 'Tentar de novo' }) !== null,
      ).toBe(true);
    });
    const retry = screen.queryByRole('button', { name: 'Tentar de novo' });
    if (profileSelect().value !== 'main' && retry) await user.click(retry);
    await waitFor(() => {
      expect(profileSelect()).toHaveValue('main');
    });
    expect(screen.getByRole('alert')).toHaveTextContent(GONE);
    await waitFor(() => {
      expect(rowDescriptions().length).toBeGreaterThan(0);
    });
  });

  describe('item cujo perfil já não existe (404 do perfil no PUT e no DELETE)', () => {
    /** The profile leaves the map, its items stay (a late write of the copy, say). */
    function dropProfileKeepItems(id: string) {
      db.requirementProfiles = db.requirementProfiles.filter((item) => item.id !== id);
    }

    it('PUT: a mensagem da API no diálogo, a tela volta ao principal e fechar leva o foco ao título', async () => {
      const { user } = await openRequirements('examiner');
      await choose(user, 'Perfil do Sensei');
      await user.click(await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` }));
      const dialog = await screen.findByRole('dialog', { name: 'Editar requisito' });
      dropProfileKeepItems(SENSEI);
      const before = db.requirements.filter((item) => item.profile_id === SENSEI);
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(NOT_FOUND);
      await waitFor(() => {
        expect(profileSelect()).toHaveValue('main');
      });
      expect(profileOptions()).not.toContain('Perfil do Sensei');
      expect(db.requirements.filter((item) => item.profile_id === SENSEI)).toEqual(before);

      await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });
      expect(screen.getByRole('alert')).toHaveTextContent(GONE);
    });

    it('DELETE (master): a mensagem da API na confirmação, a tela volta ao principal e fechar leva o foco ao título', async () => {
      const { user } = await openRequirements('master');
      await choose(user, 'Perfil do Sensei');
      await waitFor(() => {
        expect(profileSelect()).toHaveValue(SENSEI);
      });
      await user.click(
        await screen.findByRole('button', { name: `Excluir ${BRANCA_CINZA_FIRST}` }),
      );
      const confirm = await screen.findByRole('dialog', { name: 'Excluir requisito' });
      dropProfileKeepItems(SENSEI);
      const before = db.requirements.length;
      await user.click(within(confirm).getByRole('button', { name: 'Excluir' }));
      expect(await within(confirm).findByRole('alert')).toHaveTextContent(NOT_FOUND);
      await waitFor(() => {
        expect(profileSelect()).toHaveValue('main');
      });
      expect(db.requirements).toHaveLength(before);

      await user.click(within(confirm).getByRole('button', { name: 'Cancelar' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(title()).toHaveFocus();
      });
    });
  });

  it('celular (390 px): a releitura atrasada não tira as ações dos cartões depois do fim da cópia', async () => {
    holdClock();
    setViewportWidth(390);
    const { user } = await renderApp({ route: paths.requirements, signedInAs: 'examiner' });
    await screen.findByRole('list', { name: 'Requisitos' });
    await choose(user, 'Perfil de verão (copiando)');
    await within(profileState()).findByText(/^Copiando…/);

    // The reread is read by the server while the copy goes on, and its answer is held.
    let open: () => void = () => undefined;
    let reach: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    server.use(
      http.get(`${PROFILES_URL}/:id`, async () => {
        const seen = { ...stored(SUMMER), copied_items: 16 };
        reach();
        await closed;
        return HttpResponse.json(seen);
      }),
    );
    passTime(PROFILE_REREAD_MS);
    await act(async () => {
      await reached;
    });
    finishCopy();
    windowRefocus();
    expect(await screen.findByText(DONE)).toBeInTheDocument();
    const edit = await screen.findByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` });
    expect(edit.closest('li')).not.toBeNull();
    act(() => {
      edit.focus();
    });

    open();
    await settle();
    expect(screen.queryByText(COPYING_LOCK)).not.toBeInTheDocument();
    expect(screen.getAllByText(DONE)).toHaveLength(1);
    expect(screen.getByRole('button', { name: `Editar ${BRANCA_CINZA_FIRST}` })).toHaveFocus();
  });
});
