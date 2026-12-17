import { ConfigError, type AppConfig } from '../app/config';
import { loadMockAuth } from '../app/mockGate';
import type { AuthService } from './types';

/** Pick the implementation; each one is loaded only when used. */
export async function createAuth(config: AppConfig): Promise<AuthService> {
  const mockAuth = config.useMocks ? await loadMockAuth() : null;
  if (mockAuth) return mockAuth;
  // `readConfig` only leaves out the Cognito ids with the mocks on, which are always bundled
  // then (`MOCKS_BUNDLED`); the check narrows the type.
  if (!config.cognito) {
    throw new ConfigError(
      'Configuração incompleta: defina VITE_COGNITO_USER_POOL_ID e VITE_COGNITO_CLIENT_ID.',
    );
  }
  const { createCognitoAuth } = await import('./cognitoAuth');
  return createCognitoAuth(config.cognito);
}
