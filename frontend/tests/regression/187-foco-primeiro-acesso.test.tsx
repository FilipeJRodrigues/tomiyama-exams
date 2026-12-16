/**
 * Erro: no login, quando o primeiro acesso troca a tela para "Defina uma nova senha"
 * (`NewPasswordForm` em `LoginPage.tsx`, que usa o `AuthCard` sem `focusTitle`), o foco do
 * teclado cai no `body`: o botão "Entrar" (ou o campo em que se apertou Enter) sai da tela e
 * nada recebe o foco. Quem usa teclado ou leitor de tela não percebe que a etapa mudou e
 * volta ao começo da página.
 * Esperado: ao abrir a etapa, o foco vai para o título "Defina uma nova senha", como nas
 * outras etapas dos fluxos de entrada ("Confirme seu e-mail" no cadastro, "Crie uma nova
 * senha" na recuperação), e uma vez só: digitar nos campos e as recusas do formulário (senhas
 * diferentes, erro devolvido pelo login) não puxam o foco de volta para o título, e o título
 * não entra na ordem do Tab (§ 6.7, teclado). O anel de foco do título fica com o #194.
 * Issue: #187
 */
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { paths } from '../../src/app/navigation';
import { createMockAuth } from '../../src/auth/mockAuth';
import { MOCK_TEMPORARY_PASSWORD } from '../../src/auth/mockConstants';
import { AuthError } from '../../src/auth/types';
import { renderApp, type RenderAppResult } from '../render';

const TITLE = 'Defina uma nova senha';
const NEW_PASSWORD = 'senha-nova-1';
/** Message of the Cognito `InvalidPasswordException` (`cognitoAuth.ts`). */
const INVALID_PASSWORD = 'A senha não atende aos requisitos: pelo menos 8 caracteres.';

type Submit = 'clique' | 'Enter';
const SUBMITS: Submit[] = ['clique', 'Enter'];

/** Every element that received the focus during the test, in order (`focusin`). */
let focusLog: EventTarget[] = [];

function logFocus(event: FocusEvent) {
  if (event.target) focusLog.push(event.target);
}

/** How many times the title of the step received the focus (any element with that title). */
function titleFocusCount(): number {
  return focusLog.filter(
    (target) => target instanceof HTMLHeadingElement && target.textContent === TITLE,
  ).length;
}

beforeEach(() => {
  focusLog = [];
  document.addEventListener('focusin', logFocus);
});

afterEach(() => {
  document.removeEventListener('focusin', logFocus);
});

/** Signs in with the temporary password and returns the title of the new password step. */
async function openNewPasswordStep(
  { user }: RenderAppResult,
  submit: Submit = 'clique',
): Promise<HTMLElement> {
  await user.type(await screen.findByLabelText(/^E-mail/), 'novo@example.com');
  await user.type(screen.getByLabelText(/^Senha/), MOCK_TEMPORARY_PASSWORD);
  if (submit === 'Enter') await user.keyboard('{Enter}');
  else await user.click(screen.getByRole('button', { name: 'Entrar' }));
  return screen.findByRole('heading', { level: 1, name: TITLE });
}

/** Fills both fields of the step (clicking each one first) and submits by click or Enter. */
async function submitNewPassword(
  { user }: RenderAppResult,
  password: string,
  confirmation: string,
  submit: Submit,
) {
  await user.click(screen.getByLabelText(/^Nova senha/));
  await user.keyboard(password);
  await user.click(screen.getByLabelText(/^Confirme a nova senha/));
  await user.keyboard(confirmation);
  if (submit === 'Enter') await user.keyboard('{Enter}');
  else await user.click(screen.getByRole('button', { name: 'Salvar senha e entrar' }));
}

describe('primeiro acesso: foco ao abrir "Defina uma nova senha" (§ 6.7, #187)', () => {
  it.each(SUBMITS)('leva o foco ao título ao abrir a etapa (envio por %s)', async (submit) => {
    const app = await renderApp({ route: paths.login });
    const title = await openNewPasswordStep(app, submit);

    expect(title).toHaveFocus();
    expect(app.router.state.location.pathname).toBe(paths.login);
  });
});

describe('primeiro acesso: o foco vai ao título uma vez só (guardas do #187)', () => {
  it('o título não entra na ordem do Tab: o Tab vai para "Nova senha" e não volta', async () => {
    const app = await renderApp({ route: paths.login });
    const title = await openNewPasswordStep(app);

    await app.user.tab();
    const field = screen.getByLabelText(/^Nova senha/);
    expect(field).toHaveFocus();
    await app.user.tab({ shift: true });
    expect(title).not.toHaveFocus();
  });

  it('digitar nos campos mantém o foco no campo, sem voltar ao título', async () => {
    const app = await renderApp({ route: paths.login });
    const title = await openNewPasswordStep(app);
    const atOpening = titleFocusCount();
    expect(atOpening).toBeLessThanOrEqual(1);

    const password = screen.getByLabelText(/^Nova senha/);
    await app.user.click(password);
    for (const character of NEW_PASSWORD) {
      await app.user.keyboard(character);
      expect(password).toHaveFocus();
    }
    const confirmation = screen.getByLabelText(/^Confirme a nova senha/);
    await app.user.click(confirmation);
    for (const character of NEW_PASSWORD) {
      await app.user.keyboard(character);
      expect(confirmation).toHaveFocus();
    }

    // The log does see the focus moves (otherwise the count below proves nothing).
    expect(focusLog).toContain(password);
    expect(focusLog).toContain(confirmation);
    expect(titleFocusCount()).toBe(atOpening);
    expect(title).not.toHaveFocus();
  });

  it.each(SUBMITS)(
    'a recusa por senhas diferentes não devolve o foco ao título (envio por %s)',
    async (submit) => {
      const app = await renderApp({ route: paths.login });
      const title = await openNewPasswordStep(app);
      const atOpening = titleFocusCount();
      expect(atOpening).toBeLessThanOrEqual(1);

      await submitNewPassword(app, NEW_PASSWORD, 'outra-senha-1', submit);
      expect(await screen.findByRole('alert')).toHaveTextContent('As senhas não conferem.');

      expect(title).not.toHaveFocus();
      expect(titleFocusCount()).toBe(atOpening);
      expect(screen.getByRole('heading', { level: 1, name: TITLE })).toBe(title);
    },
  );

  it.each(SUBMITS)(
    'o erro devolvido pelo login não devolve o foco ao título (envio por %s)',
    async (submit) => {
      const auth = createMockAuth(window.sessionStorage);
      const confirmNewPassword = vi
        .spyOn(auth, 'confirmNewPassword')
        .mockRejectedValueOnce(new AuthError(INVALID_PASSWORD));
      const app = await renderApp({ route: paths.login, auth });
      const title = await openNewPasswordStep(app);
      const atOpening = titleFocusCount();
      expect(atOpening).toBeLessThanOrEqual(1);

      await submitNewPassword(app, NEW_PASSWORD, NEW_PASSWORD, submit);
      expect(await screen.findByRole('alert')).toHaveTextContent(INVALID_PASSWORD);
      // Waits for the end of the submission (the button leaves the loading state).
      expect(
        await screen.findByRole('button', { name: 'Salvar senha e entrar' }),
      ).not.toHaveAttribute('data-loading');

      expect(confirmNewPassword).toHaveBeenCalledTimes(1);
      expect(title).not.toHaveFocus();
      expect(titleFocusCount()).toBe(atOpening);
      expect(screen.getByRole('heading', { level: 1, name: TITLE })).toBe(title);
    },
  );
});
