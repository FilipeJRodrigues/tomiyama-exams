/**
 * Erro: na tela de Requisitos, com um perfil em cópia escolhido ("Copiando… (N de M)"), a
 * releitura do perfil (`GET /requirement-profiles/{id}`, a cada 5 s) e a lista de perfis
 * (`GET /requirement-profiles`, recarregada quando a janela volta ao foco) podem estar no ar ao
 * mesmo tempo. Se a cópia termina entre as duas leituras do servidor e a resposta mais antiga
 * (ainda `COPYING`) chega por último, ela substitui no cache o perfil que já estava `READY`: a
 * tela volta a "Copiando… (N de M)" com a lista só para leitura (somem "Novo requisito",
 * "Editar" e "Excluir"), a releitura recomeça e, 5 s depois, o aviso "Cópia do perfil “…”
 * concluída." aparece de novo e a lista é recarregada outra vez.
 * Esperado: um perfil pronto nunca volta a `COPYING` (`backend/README.md`, "Perfis de
 * requisitos": "um perfil `READY` nunca volta a `COPYING`"). Depois que a tela viu o perfil
 * pronto, uma resposta atrasada com o perfil ainda em cópia não o tira de pronto: as ações
 * continuam, o selo e o cadeado não voltam, e o fim da cópia é anunciado uma vez só (§ 6.5,
 * § 6.7, RN017).
 * Issue: #144 (etapa 4a)
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_REREAD_MS } from '../../src/api/queries';
import { MAIN_PROFILE, type RequirementProfile } from '../../src/api/types';
import { paths } from '../../src/app/navigation';
import {
  MOCK_PROFILE_IDS,
  createMockDb,
  mockCopyOf,
  mockRequirements,
  type MockDb,
} from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const COPYING_LOCK = 'Somente leitura até o fim da cópia.';
const DONE = 'Cópia do perfil “Perfil de verão” concluída.';
const TOTAL = mockRequirements.length;
const SUMMER = MOCK_PROFILE_IDS.copying;

let db: MockDb;

function profileSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'Perfil de requisitos' });
}

function stored(): RequirementProfile {
  const profile = db.requirementProfiles.find((item) => item.id === SUMMER);
  if (!profile) throw new Error('sem o perfil de verão');
  return profile;
}

/** The background copy ends on the server: every item is there and the profile is READY. */
function finishCopy() {
  const present = new Set(
    db.requirements.filter((item) => item.profile_id === SUMMER).map((item) => item.id),
  );
  for (const item of mockRequirements) {
    const copy = mockCopyOf(item, SUMMER);
    if (!present.has(copy.id)) db.requirements.push(copy);
  }
  Object.assign(stored(), { status: 'READY', copied_items: TOTAL, total_items: TOTAL });
}

/**
 * A gate the handler waits on: `reach()` says the server already read the profiles (the answer
 * is fixed from then on), `open()` lets the held answer go.
 */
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

/**
 * Waits until the server has read the profiles for the held answer (a promise: `waitFor` does
 * not poll while `setInterval` is fake).
 */
async function untilReached(held: { reached: Promise<void> }) {
  await act(async () => {
    await held.reached;
  });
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

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
}

async function openOnSummer(): Promise<UserEvent> {
  const { user } = await renderApp({ route: paths.requirements, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: 'Requisitos' });
  await waitFor(() => {
    expect(
      within(profileSelect())
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toContain('Perfil de verão (copiando)');
  });
  await user.selectOptions(profileSelect(), 'Perfil de verão (copiando)');
  // Whatever the progress: a reread may already have moved it.
  await screen.findByText(/^Copiando… \(\d+ de \d+\)$/);
  return user;
}

/** The screen shows the profile ready: actions, no seal nor lock, the end announced once. */
async function expectStillReady() {
  await settle();
  expect(screen.queryByText(COPYING_LOCK)).not.toBeInTheDocument();
  expect(screen.queryByText(/^Copiando…/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Novo requisito' })).toBeInTheDocument();
  expect(screen.getAllByText(DONE)).toHaveLength(1);
  // Nothing more to read again: the copy is over.
  passTime(PROFILE_REREAD_MS * 3);
  await settle();
  expect(screen.queryByText(COPYING_LOCK)).not.toBeInTheDocument();
  expect(screen.getAllByText(DONE)).toHaveLength(1);
}

describe('#144 resposta atrasada com o perfil ainda em cópia (§ 6.5, RN017)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  it('rn017 a releitura lida antes do fim da cópia chega depois da lista de perfis já pronta', async () => {
    await openOnSummer();
    // The reread is read by the server while the copy goes on, and its answer is held.
    const held = gate();
    server.use(
      http.get(`${PROFILES_URL}/:id`, async () => {
        const seen = { ...stored(), copied_items: 16 };
        held.reach();
        await held.closed;
        return HttpResponse.json(seen);
      }),
    );
    passTime(PROFILE_REREAD_MS);
    await untilReached(held);

    // The copy ends; the window gets the focus back and the list of profiles says READY.
    finishCopy();
    windowRefocus();
    expect(await screen.findByText(DONE)).toBeInTheDocument();
    await screen.findByRole('button', { name: 'Novo requisito' });

    // The old reread lands now.
    held.open();
    await expectStillReady();
    expect(profileSelect()).toHaveValue(SUMMER);
  });

  it('rn017 a lista de perfis lida antes do fim da cópia chega depois da releitura já pronta', async () => {
    await openOnSummer();
    // The list of profiles is read by the server while the copy goes on, and its answer is held.
    const held = gate();
    server.use(
      http.get(PROFILES_URL, async () => {
        const seen = db.requirementProfiles.map((profile) => ({ ...profile }));
        held.reach();
        await held.closed;
        return HttpResponse.json([
          { ...MAIN_PROFILE },
          ...seen.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
        ]);
      }),
    );
    windowRefocus();
    await untilReached(held);

    // The copy ends; the reread says READY.
    finishCopy();
    passTime(PROFILE_REREAD_MS);
    expect(await screen.findByText(DONE)).toBeInTheDocument();
    await screen.findByRole('button', { name: 'Novo requisito' });

    // The old list lands now.
    held.open();
    await expectStillReady();
    expect(profileSelect()).toHaveValue(SUMMER);
  });
});
