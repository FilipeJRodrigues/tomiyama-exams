/**
 * Primeiro acesso por teclado (§ 6.1 e § 6.7, #187), além do teste de regressão
 * `tests/regression/187-foco-primeiro-acesso.test.tsx`:
 *
 * - o fluxo inteiro só com o teclado: Tab até "E-mail", Enter na "Senha", o foco no título
 *   "Defina uma nova senha", Tab pelos campos e pelo botão, Enter no botão e a volta à área
 *   logada, com o título focado uma vez só;
 * - o que o leitor de tela anuncia: o único `h1`, com o nome da etapa, fora da ordem do Tab;
 * - a etapa aberta depois da recuperação de senha, quando o título "Entrar" já recebeu o foco;
 * - uma troca do `status` do `useAuth` durante a etapa (a sessão lida tarde) não remonta o
 *   formulário nem puxa o foco de volta ao título;
 * - o duplo clique em "Entrar" abre a etapa uma vez só;
 * - em tela de toque de 390 px, o mesmo foco.
 */
import { screen } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { paths } from '../../src/app/navigation';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_RESET_CODE, MOCK_TEMPORARY_PASSWORD } from '../../src/auth/mockConstants';
import type { AuthUser } from '../../src/auth/types';
import { installMockApi } from '../msw-server';
import { renderApp, type RenderAppResult } from '../render';
import { setTouchScreen, setViewportWidth } from '../viewport';

const TITLE = 'Defina uma nova senha';
const NEW_PASSWORD = 'senha-nova-1';

/** Every element that received the focus during the test, in order (`focusin`). */
let focusLog: EventTarget[] = [];

function logFocus(event: FocusEvent) {
  if (event.target) focusLog.push(event.target);
}

/** How many times a heading with this text received the focus. */
function headingFocusCount(text: string): number {
  return focusLog.filter(
    (target) => target instanceof HTMLHeadingElement && target.textContent === text,
  ).length;
}

beforeEach(() => {
  installMockApi();
  focusLog = [];
  document.addEventListener('focusin', logFocus);
});

afterEach(() => {
  document.removeEventListener('focusin', logFocus);
});

async function signInWithTemporaryPassword({ user }: RenderAppResult): Promise<HTMLElement> {
  await user.type(await screen.findByLabelText(/^E-mail/), 'novo@example.com');
  await user.type(screen.getByLabelText(/^Senha/), MOCK_TEMPORARY_PASSWORD);
  await user.click(screen.getByRole('button', { name: 'Entrar' }));
  return screen.findByRole('heading', { level: 1, name: TITLE });
}

describe('primeiro acesso só com o teclado (§ 6.7, #187)', () => {
  it('do e-mail à área logada: título focado ao abrir a etapa, uma vez só', async () => {
    const { user, router } = await renderApp({ route: paths.login });
    const email = await screen.findByLabelText(/^E-mail/);

    await user.tab();
    expect(email).toHaveFocus();
    await user.keyboard('novo@example.com');
    await user.tab();
    expect(screen.getByLabelText(/^Senha/)).toHaveFocus();
    await user.keyboard(`${MOCK_TEMPORARY_PASSWORD}{Enter}`);

    const title = await screen.findByRole('heading', { level: 1, name: TITLE });
    expect(title).toHaveFocus();
    expect(screen.queryByRole('heading', { name: 'Entrar' })).not.toBeInTheDocument();

    await user.tab();
    const password = screen.getByLabelText(/^Nova senha/);
    expect(password).toHaveFocus();
    await user.keyboard(NEW_PASSWORD);
    await user.tab(); // "Mostrar senha" of "Nova senha"
    await user.tab();
    const confirmation = screen.getByLabelText(/^Confirme a nova senha/);
    expect(confirmation).toHaveFocus();
    await user.keyboard(NEW_PASSWORD);
    await user.tab(); // "Mostrar senha" of "Confirme a nova senha"
    await user.tab();
    const save = screen.getByRole('button', { name: 'Salvar senha e entrar' });
    expect(save).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(await screen.findByRole('heading', { level: 1, name: 'Alunos' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(paths.students);
    expect(screen.queryByRole('heading', { name: TITLE })).not.toBeInTheDocument();
    // The focus never stays on an element that left the page.
    expect(document.body.contains(document.activeElement)).toBe(true);
    expect(headingFocusCount(TITLE)).toBe(1);
  });

  it('o leitor de tela anuncia a etapa: o único h1, com o nome dela, fora da ordem do Tab', async () => {
    const app = await renderApp({ route: paths.login });
    const title = await signInWithTemporaryPassword(app);

    expect(document.activeElement).toBe(title);
    expect(title.tagName).toBe('H1');
    expect(title).toHaveAccessibleName(TITLE);
    expect(title).toHaveAttribute('tabindex', '-1');
    expect(title.closest('[aria-hidden="true"], [inert]')).toBeNull();
    expect(screen.getByRole('main')).toContainElement(title);
    expect(screen.getAllByRole('heading', { level: 1 })).toEqual([title]);
  });

  it('o duplo clique em "Entrar" abre a etapa uma vez e foca o título uma vez', async () => {
    const app = await renderApp({ route: paths.login });
    await app.user.type(await screen.findByLabelText(/^E-mail/), 'novo@example.com');
    await app.user.type(screen.getByLabelText(/^Senha/), MOCK_TEMPORARY_PASSWORD);
    await app.user.dblClick(screen.getByRole('button', { name: 'Entrar' }));

    const title = await screen.findByRole('heading', { level: 1, name: TITLE });
    expect(title).toHaveFocus();
    expect(headingFocusCount(TITLE)).toBe(1);
  });

  it('em tela de toque de 390 px, o título também recebe o foco', async () => {
    setViewportWidth(390);
    setTouchScreen(true);
    const app = await renderApp({ route: paths.login });
    const title = await signInWithTemporaryPassword(app);

    expect(title).toHaveFocus();
    await app.user.tab();
    expect(screen.getByLabelText(/^Nova senha/)).toHaveFocus();
  });
});

describe('primeiro acesso depois da recuperação de senha (#187 com o foco do "Entrar")', () => {
  it('"Entrar" recebe o foco ao voltar da recuperação; a etapa nova leva o foco ao título dela', async () => {
    const { user } = await renderApp({ route: paths.forgotPassword });
    await user.type(await screen.findByLabelText(/^E-mail/), 'novo@example.com');
    await user.click(screen.getByRole('button', { name: 'Enviar código' }));
    await screen.findByRole('heading', { level: 1, name: 'Crie uma nova senha' });
    await user.type(screen.getByLabelText(/^Código/), MOCK_RESET_CODE);
    await user.type(screen.getByLabelText(/^Nova senha/), 'senha-recuperada-1');
    await user.type(screen.getByLabelText(/^Confirme a nova senha/), 'senha-recuperada-1');
    await user.click(screen.getByRole('button', { name: 'Salvar nova senha' }));

    const signInTitle = await screen.findByRole('heading', { level: 1, name: 'Entrar' });
    expect(signInTitle).toHaveFocus();
    expect(screen.getByLabelText(/^E-mail/)).toHaveValue('novo@example.com');

    await user.type(screen.getByLabelText(/^Senha/), MOCK_TEMPORARY_PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Entrar' }));
    const title = await screen.findByRole('heading', { level: 1, name: TITLE });
    expect(title).toHaveFocus();
    expect(headingFocusCount('Entrar')).toBe(1);
    expect(headingFocusCount(TITLE)).toBe(1);

    await user.click(screen.getByLabelText(/^Nova senha/));
    await user.keyboard(NEW_PASSWORD);
    expect(screen.getByLabelText(/^Nova senha/)).toHaveFocus();
    expect(headingFocusCount(TITLE)).toBe(1);
  });
});

describe('troca do status do login durante a etapa (#187, sem remontar)', () => {
  it.each<[string, AuthUser | null]>([
    ['sem sessão', null],
    [
      'com uma sessão antiga',
      { id: 'u-antigo', email: 'antigo@example.com', role: 'guardian', isMaster: false },
    ],
  ])(
    'a sessão lida tarde (%s) não remonta o formulário nem devolve o foco ao título',
    async (_case, stored) => {
      const auth = createMockAuth(null);
      let resolveSession: (user: AuthUser | null) => void = () => undefined;
      const session = new Promise<AuthUser | null>((resolve) => {
        resolveSession = resolve;
      });
      // The first read of the session (AuthProvider mount) answers only when the test says.
      auth.getCurrentUser = () => session;
      const app = await renderApp({ route: paths.login, auth });

      const title = await signInWithTemporaryPassword(app);
      expect(title).toHaveFocus();
      const password = screen.getByLabelText(/^Nova senha/);
      await app.user.click(password);
      await app.user.keyboard('abc');

      await act(async () => {
        resolveSession(stored);
        await session;
      });

      expect(screen.getByRole('heading', { level: 1, name: TITLE })).toBe(title);
      expect(screen.getByLabelText(/^Nova senha/)).toBe(password);
      expect(password).toHaveValue('abc');
      expect(password).toHaveFocus();
      expect(headingFocusCount(TITLE)).toBe(1);
      expect(app.router.state.location.pathname).toBe(paths.login);
    },
  );
});
