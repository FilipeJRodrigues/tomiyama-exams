/**
 * #132: a build without the mocks leaves the mock code out of `dist/`. The bundler drops it
 * because `MOCKS_BUNDLED` (src/app/mockGate.ts) compares `import.meta.env` with literals only;
 * these tests keep it equal to `mocksBundled` (the rule the build reads to drop MSW's worker)
 * and never off when the site would run on the mocks (`mocksRequested`, used by `readConfig`).
 *
 * The real build, with `dist/` checked for mock chunks, texts and `mockServiceWorker.js`, is in
 * `tests/scripts/build-without-mocks.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readConfig } from '../../src/app/config';
import { mocksBundled, mocksRequested, type MockSwitch } from '../../src/app/mockMode';

/** What the bundler sees for each `VITE_USE_MOCKS` and `DEV`. */
const CASES: [MockSwitch, { requested: boolean; bundled: boolean }][] = [
  // `npm run dev` and the CI build, without the variable.
  [{ DEV: true }, { requested: true, bundled: true }],
  [{ DEV: false }, { requested: false, bundled: false }],
  [
    { VITE_USE_MOCKS: '', DEV: true },
    { requested: true, bundled: true },
  ],
  [
    { VITE_USE_MOCKS: '', DEV: false },
    { requested: false, bundled: false },
  ],
  // The Amplify build (scripts/check-deploy-env.ts asks for false).
  [
    { VITE_USE_MOCKS: 'false', DEV: false },
    { requested: false, bundled: false },
  ],
  [
    { VITE_USE_MOCKS: 'false', DEV: true },
    { requested: false, bundled: false },
  ],
  // A local build with the mocks on (`npm run preview`).
  [
    { VITE_USE_MOCKS: 'true', DEV: false },
    { requested: true, bundled: true },
  ],
  [
    { VITE_USE_MOCKS: ' TRUE ', DEV: false },
    { requested: true, bundled: true },
  ],
  // Off for the site but not exactly "false": the code stays, unused, and the build warns.
  [
    { VITE_USE_MOCKS: 'FALSE', DEV: false },
    { requested: false, bundled: true },
  ],
  [
    { VITE_USE_MOCKS: ' false ', DEV: false },
    { requested: false, bundled: true },
  ],
  [
    { VITE_USE_MOCKS: '  ', DEV: false },
    { requested: false, bundled: true },
  ],
  [
    { VITE_USE_MOCKS: '0', DEV: false },
    { requested: false, bundled: true },
  ],
];

const AWS = {
  VITE_API_URL: 'https://api.example.com',
  VITE_COGNITO_USER_POOL_ID: 'us-east-2_example',
  VITE_COGNITO_CLIENT_ID: 'client-example',
};

/** Load the gate again, as a bundle built with `env` would read it. */
async function gateBuiltWith(env: MockSwitch) {
  vi.stubEnv('VITE_USE_MOCKS', env.VITE_USE_MOCKS);
  vi.stubEnv('DEV', env.DEV);
  vi.resetModules();
  return import('../../src/app/mockGate');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('../../src/mocks/browser');
  vi.resetModules();
});

describe('mocks in the bundle (#132)', () => {
  it.each(CASES)('VITE_USE_MOCKS and DEV %j', async (env, expected) => {
    expect(mocksRequested(env)).toBe(expected.requested);
    expect(readConfig({ ...AWS, ...env }).useMocks).toBe(expected.requested);
    expect(mocksBundled(env)).toBe(expected.bundled);
    const { MOCKS_BUNDLED } = await gateBuiltWith(env);
    expect(MOCKS_BUNDLED).toBe(expected.bundled);
  });

  it('never leaves out the mocks the site runs on', () => {
    for (const [env] of CASES) {
      expect([env, !mocksRequested(env) || mocksBundled(env)]).toEqual([env, true]);
    }
  });
});

describe('the gate to the mock modules (#132)', () => {
  async function gateWithWorkerSpy(env: MockSwitch) {
    const startMockWorker = vi.fn<(apiUrl: string) => Promise<void>>(() => Promise.resolve());
    vi.doMock('../../src/mocks/browser', () => ({ startMockWorker }));
    const gate = await gateBuiltWith(env);
    return { gate, startMockWorker };
  }

  it('starts MSW and loads the simulated login in a bundle with the mocks', async () => {
    const { gate, startMockWorker } = await gateWithWorkerSpy({ VITE_USE_MOCKS: 'true' });
    await gate.startMockApi('/api');
    expect(startMockWorker).toHaveBeenCalledExactlyOnceWith('/api');
    const auth = await gate.loadMockAuth();
    expect(auth?.supportsRoleChoice).toBe(true);
  });

  it('does nothing in a bundle without the mocks', async () => {
    const { gate, startMockWorker } = await gateWithWorkerSpy({
      VITE_USE_MOCKS: 'false',
      DEV: false,
    });
    await gate.startMockApi('/api');
    expect(startMockWorker).not.toHaveBeenCalled();
    await expect(gate.loadMockAuth()).resolves.toBeNull();
  });

  it('createAuth gives the simulated login with the mocks on', async () => {
    await gateBuiltWith({ VITE_USE_MOCKS: 'true' });
    const { createAuth } = await import('../../src/auth/createAuth');
    const auth = await createAuth({ useMocks: true, apiUrl: '/api', cognito: null });
    expect(auth.supportsRoleChoice).toBe(true);
  });

  it('createAuth shows the configuration error when the bundle has no mocks and no Cognito', async () => {
    await gateBuiltWith({ VITE_USE_MOCKS: 'false', DEV: false });
    const { createAuth } = await import('../../src/auth/createAuth');
    await expect(createAuth({ useMocks: true, apiUrl: '/api', cognito: null })).rejects.toThrow(
      'Configuração incompleta: defina VITE_COGNITO_USER_POOL_ID e VITE_COGNITO_CLIENT_ID.',
    );
  });
});

describe('every way into the mock code goes through the gate (#132)', () => {
  const SOURCES = import.meta.glob<string>('../../src/**/*.{ts,tsx}', {
    query: '?raw',
    import: 'default',
    eager: true,
  });
  /** The mock code: what a build without the mocks must leave out. */
  const MOCK_MODULE = /\/src\/(?:mocks\/|auth\/mock(?:Auth|Token|Constants)\.ts$)/;
  /** A specifier that points at a mock module (`../mocks/browser`, `./mockAuth`...). */
  const MOCK_SPECIFIER = /['"][^'"]*(?:\/mocks\/|\/mock(?:Auth|Token|Constants))[^'"]*['"]/;
  const GATE = '/src/app/mockGate.ts';

  function linesOutsideTheMocks(pattern: RegExp, skip: (path: string) => boolean): string[] {
    const found: string[] = [];
    for (const [path, source] of Object.entries(SOURCES)) {
      if (MOCK_MODULE.test(path) || skip(path)) continue;
      source.split(/\r?\n/).forEach((line, index) => {
        if (pattern.test(line)) found.push(`${path}:${String(index + 1)}  ${line.trim()}`);
      });
    }
    return found;
  }

  it('the import() of a mock module only in src/app/mockGate.ts', () => {
    const dynamic = new RegExp(`import\\(\\s*${MOCK_SPECIFIER.source}`);
    expect(linesOutsideTheMocks(dynamic, (path) => path.endsWith(GATE))).toEqual([]);
    expect(SOURCES[`../..${GATE}`]).toMatch(dynamic);
  });

  it('no static import of the mock code, except the hints of mockConstants behind MOCKS_BUNDLED', () => {
    const imports = new RegExp(`from\\s+${MOCK_SPECIFIER.source}`);
    const found = linesOutsideTheMocks(imports, () => false).filter(
      (line) => !/['"][^'"]*\/mockConstants['"]/.test(line),
    );
    expect(found).toEqual([]);
    for (const [path, source] of Object.entries(SOURCES)) {
      if (MOCK_MODULE.test(path) || !/from\s+['"][^'"]*\/mockConstants['"]/.test(source)) continue;
      expect([path, source.includes('{MOCKS_BUNDLED && ')]).toEqual([path, true]);
    }
  });
});
