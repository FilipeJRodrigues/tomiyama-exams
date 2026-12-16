/**
 * The `VITE_USE_MOCKS` rules, shared by the site and the build.
 *
 * No `import.meta` and no Node API, so `vite.config.ts` (through `scripts/mockWorker.ts`) and
 * the tests import it as is.
 */

export interface MockSwitch {
  VITE_USE_MOCKS?: string | undefined;
  DEV?: boolean | undefined;
}

/**
 * Whether the site runs on the mocks (`readConfig`): "true" turns them on, any other value
 * turns them off, and an empty value follows `DEV` (on in `npm run dev`, off in
 * `npm run build`). Case and surrounding spaces do not matter.
 */
export function mocksRequested(env: MockSwitch): boolean {
  const raw = (env.VITE_USE_MOCKS ?? '').trim().toLowerCase();
  return raw === '' ? env.DEV === true : raw === 'true';
}

/**
 * Whether a bundle built with `env` carries the mock code and MSW's worker: the rule of
 * `MOCKS_BUNDLED` (`src/app/mockGate.ts`), which may only compare with literals.
 *
 * Off only when the build says so for sure: exactly "false", or empty in a build. Any other
 * value keeps the mocks in the bundle and `mocksRequested` decides at runtime, so it is never
 * off when `mocksRequested` is on. A value that turns the mocks off without being exactly
 * "false" (such as "FALSE") keeps them in the bundle, unused; the build warns about it.
 */
export function mocksBundled(env: MockSwitch): boolean {
  if (env.VITE_USE_MOCKS === 'false') return false;
  return env.VITE_USE_MOCKS ? true : env.DEV === true;
}
