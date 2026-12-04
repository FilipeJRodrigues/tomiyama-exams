/**
 * Erro: na tela de Requisitos, com um perfil em "Cópia parada" escolhido, a lista de perfis
 * (`GET /requirement-profiles`, recarregada quando a janela volta ao foco) pode estar no ar
 * quando o examinador clica em "Retomar cópia". Se o servidor leu a lista antes da retomada e a
 * resposta chega depois do 202, ela substitui no cache o perfil já retomado: a tela mostra de
 * novo "Cópia parada" e o botão "Retomar cópia" (junto do aviso "Cópia do perfil “…”
 * retomada."), a releitura a cada 5 s não acontece (perfil parado não é relido) e o progresso
 * some até a próxima leitura da lista; um novo clique em "Retomar cópia" só recebe o 409 "A
 * cópia deste perfil está em andamento. Aguarde.". A criação já trata o caso análogo (cancela a
 * lista em voo no 202 e `keepRecentlyCreated`); a retomada (`useResumeRequirementProfileCopy`,
 * `src/api/queries.ts`) não.
 * Esperado: depois do 202 da retomada, uma lista lida antes dela não devolve o perfil a "Cópia
 * parada": a tela continua em "Copiando…", sem "Retomar cópia", e a releitura segue mostrando
 * o progresso (§ 6.5, § 3.2.1, RN017; `backend/README.md`, "A cópia em segundo plano": a
 * retomada grava o novo sinal de vida).
 * Issue: #144 (etapa 4b)
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MAIN_PROFILE, type RequirementProfile } from '../../src/api/types';
import { paths } from '../../src/app/navigation';
import { MOCK_PROFILE_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SUMMER = MOCK_PROFILE_IDS.copying;
const RESUMED = 'Cópia do perfil “Perfil de verão” retomada.';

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

/** Os perfis como o servidor os lista agora: o principal primeiro, depois por nome. */
function listAsServer(): RequirementProfile[] {
  const others = db.requirementProfiles
    .map((profile) => ({ ...profile }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  return [{ ...MAIN_PROFILE }, ...others];
}

/** `reach()`: o servidor já leu a lista (a resposta fica fixa); `open()`: a resposta segue. */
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

describe('lista de perfis atrasada depois de "Retomar cópia" (#144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, stalledCopy: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
  });

  it('rn017 uma lista lida antes da retomada e chegada depois do 202 não devolve "Cópia parada"', async () => {
    const { user } = await renderApp({ route: paths.requirements, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: 'Requisitos' });
    await waitFor(() => {
      expect(profileOptions()).toContain('Perfil de verão (cópia parada)');
    });
    await user.selectOptions(profileSelect(), 'Perfil de verão (cópia parada)');
    await within(profileState()).findByText('Cópia parada');

    // A janela volta ao foco: a lista de perfis sai, e o servidor a lê antes da retomada.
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

    await user.click(screen.getByRole('button', { name: 'Retomar cópia' }));
    expect(await screen.findByText(RESUMED)).toBeInTheDocument();
    expect(within(profileState()).getByText(/^Copiando…/)).toBeInTheDocument();
    // No servidor, a cópia anda de novo.
    expect(db.requirementProfiles.find((item) => item.id === SUMMER)?.copy_stalled).toBe(false);

    // A lista lida antes da retomada chega agora.
    held.open();
    await settle();
    expect(within(profileState()).queryByText('Cópia parada')).not.toBeInTheDocument();
    expect(within(profileState()).getByText(/^Copiando…/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retomar cópia' })).not.toBeInTheDocument();
    expect(profileOptions()).toContain('Perfil de verão (copiando)');
    expect(profileOptions()).not.toContain('Perfil de verão (cópia parada)');
  });
});
