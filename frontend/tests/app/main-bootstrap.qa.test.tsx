/**
 * #132 (qa-frontend): o arranque de verdade do site (`src/main.tsx`, que nenhum outro teste
 * executa). Com os mocks desligados, o site publicado nunca liga o MSW nem o login simulado,
 * mesmo quando o bundle leva o código simulado sem uso (`VITE_USE_MOCKS=FALSE`), e chega à tela
 * de entrada do Cognito sem os avisos de "Dados simulados" nem o "Perfil simulado". Sem as
 * variáveis do Cognito, mostra a tela de erro de configuração. Com os mocks ligados, liga o MSW
 * na URL da API e entra no login simulado, como antes.
 */
import { screen, within } from '@testing-library/react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Room for the first import of the whole app (routes, Mantine) on a busy CI runner. */
const BOOT_TIMEOUT = 30_000;

/** Roots created by `src/main.tsx`, unmounted after each test. */
const roots: Root[] = [];
const reactActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
  .IS_REACT_ACT_ENVIRONMENT;

const COGNITO = {
  VITE_API_URL: 'https://api.qa.invalid',
  VITE_COGNITO_USER_POOL_ID: 'us-east-2_QaExample1',
  VITE_COGNITO_CLIENT_ID: 'qaclientexample',
};
const NO_AWS = {
  VITE_API_URL: undefined,
  VITE_COGNITO_USER_POOL_ID: undefined,
  VITE_COGNITO_CLIENT_ID: undefined,
};

/** Run `src/main.tsx` as the browser does, with `env` and spies on the gate to the mocks. */
async function boot(env: Record<string, string | undefined>, { realMockAuth = false } = {}) {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  // `src/main.tsx` renders outside `act`, as in the browser.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  vi.doMock('react-dom/client', async (importOriginal) => {
    const client = await importOriginal<typeof import('react-dom/client')>();
    return {
      ...client,
      createRoot: (...args: Parameters<typeof client.createRoot>) => {
        const root = client.createRoot(...args);
        roots.push(root);
        return root;
      },
    };
  });
  const startMockApi = vi.fn<(apiUrl: string) => Promise<void>>(() => Promise.resolve());
  const loadMockAuth = vi.fn<() => Promise<null>>(() => Promise.resolve(null));
  vi.doMock('../../src/app/mockGate', async (importOriginal) => {
    const gate = await importOriginal<typeof import('../../src/app/mockGate')>();
    return {
      ...gate,
      startMockApi,
      loadMockAuth: realMockAuth ? vi.fn(gate.loadMockAuth) : loadMockAuth,
    };
  });
  vi.resetModules();
  document.body.innerHTML = '<div id="root"></div>';
  await import('../../src/main.tsx');
  const gate = await import('../../src/app/mockGate');
  return { startMockApi, loadMockAuth: vi.mocked(gate.loadMockAuth) };
}

afterEach(() => {
  for (const root of roots.splice(0)) root.unmount();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    reactActEnvironment;
  vi.unstubAllEnvs();
  vi.doUnmock('react-dom/client');
  vi.doUnmock('../../src/app/mockGate');
  vi.resetModules();
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '/');
});

describe('src/main.tsx com os mocks desligados (#132)', () => {
  it.each([
    ['VITE_USE_MOCKS=false (o build do Amplify)', 'false'],
    ['VITE_USE_MOCKS=FALSE (bundle com o código simulado sem uso)', 'FALSE'],
  ])(
    '%s: tela de entrada do Cognito, sem MSW e sem login simulado',
    async (_case, useMocks) => {
      const { startMockApi, loadMockAuth } = await boot({ ...COGNITO, VITE_USE_MOCKS: useMocks });

      expect(
        await screen.findByRole('heading', { name: 'Entrar' }, { timeout: 10_000 }),
      ).toBeVisible();
      expect(startMockApi).not.toHaveBeenCalled();
      expect(loadMockAuth).not.toHaveBeenCalled();
      expect(screen.queryByText('Dados simulados')).not.toBeInTheDocument();
      expect(screen.queryByText(/Perfil simulado/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Qualquer e-mail entra/)).not.toBeInTheDocument();
      expect(screen.getByLabelText(/E-mail/)).toBeInTheDocument();
    },
    BOOT_TIMEOUT,
  );

  it(
    'sem as variáveis do Cognito, mostra o erro de configuração e não liga o MSW',
    async () => {
      const { startMockApi, loadMockAuth } = await boot({ ...NO_AWS, VITE_USE_MOCKS: 'false' });

      const alert = await screen.findByRole('alert', {}, { timeout: 10_000 });
      expect(within(alert).getByText('Erro ao iniciar')).toBeVisible();
      expect(alert).toHaveTextContent(
        'Configuração incompleta: defina VITE_API_URL, VITE_COGNITO_USER_POOL_ID, VITE_COGNITO_CLIENT_ID ou use VITE_USE_MOCKS=true.',
      );
      expect(startMockApi).not.toHaveBeenCalled();
      expect(loadMockAuth).not.toHaveBeenCalled();
      expect(screen.queryByRole('heading', { name: 'Entrar' })).not.toBeInTheDocument();
    },
    BOOT_TIMEOUT,
  );
});

describe('src/main.tsx com os mocks ligados (#132)', () => {
  it(
    'liga o MSW na URL da API e entra no login simulado, com os avisos',
    async () => {
      const { startMockApi, loadMockAuth } = await boot(
        { ...NO_AWS, VITE_USE_MOCKS: 'true' },
        { realMockAuth: true },
      );

      expect(
        await screen.findByRole('heading', { name: 'Entrar' }, { timeout: 10_000 }),
      ).toBeVisible();
      expect(startMockApi).toHaveBeenCalledExactlyOnceWith('/api');
      expect(loadMockAuth).toHaveBeenCalledOnce();
      expect(screen.getByText('Dados simulados')).toBeVisible();
      expect(screen.getByText(/Qualquer e-mail entra/)).toBeVisible();
    },
    BOOT_TIMEOUT,
  );
});
