/**
 * #132 (qa-frontend): a regra do bundle (`MOCKS_BUNDLED`, que só compara com literais) nunca tira
 * os mocks que o site usaria (`mocksRequested`, a regra do `readConfig`), para qualquer valor de
 * `VITE_USE_MOCKS` e de `DEV`: maiúsculas misturadas, espaços e quebras de linha, espaço
 * não separável e outros valores que alguém pode digitar no console do Amplify ou no `.env.local`.
 * Complementa a tabela de `mock-gate.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readConfig } from '../../src/app/config';
import { mocksBundled, mocksRequested } from '../../src/app/mockMode';

const VALUES: (string | undefined)[] = [
  undefined,
  '',
  ' ',
  '\t\n',
  ' ',
  'true',
  'True',
  'tRuE',
  ' true',
  'true\n',
  '\ttrue\r\n',
  ' true ',
  '​true',
  'false',
  'False',
  'FALSE',
  'false\n',
  ' false',
  ' false',
  '0',
  '1',
  'yes',
  'on',
  'off',
  'no',
  'undefined',
  'null',
];
const CASES = VALUES.flatMap((value) => [true, false].map((dev) => [value, dev] as const));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('VITE_USE_MOCKS em qualquer forma (#132)', () => {
  it.each(CASES)(
    '%j com DEV %s: o bundle leva os mocks sempre que o site os usa',
    async (value, dev) => {
      const env = { VITE_USE_MOCKS: value, DEV: dev };
      const requested = mocksRequested(env);
      expect(
        readConfig({
          ...env,
          VITE_API_URL: 'https://api.example.com',
          VITE_COGNITO_USER_POOL_ID: 'us-east-2_example',
          VITE_COGNITO_CLIENT_ID: 'client-example',
        }).useMocks,
      ).toBe(requested);
      // Pedidos pelo site, então no bundle.
      expect(!requested || mocksBundled(env)).toBe(true);

      vi.stubEnv('VITE_USE_MOCKS', value);
      vi.stubEnv('DEV', dev);
      vi.resetModules();
      const { MOCKS_BUNDLED } = await import('../../src/app/mockGate');
      expect(MOCKS_BUNDLED).toBe(mocksBundled(env));
    },
  );
});
