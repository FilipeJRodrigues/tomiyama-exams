/**
 * The only way into the mock code: MSW with the simulated API and data (`src/mocks/`) and the
 * simulated login (`auth/mockAuth`).
 *
 * `MOCKS_BUNDLED` compares `import.meta.env` with literals only (no `.trim()` nor
 * `.toLowerCase()`, which the bundler does not fold in time). Vite writes `VITE_USE_MOCKS` and
 * `DEV` into the bundle as literals, so the bundler folds it into `true` or `false` while it
 * reads this module and, with `false` (the site published by Amplify), drops the `import()`s
 * below: the mock chunks never reach `dist/`. Keep every `import()` of a mock module here,
 * behind `if (MOCKS_BUNDLED)`: in another module the bundler only folds the imported constant
 * after it has split the chunks, which leaves them in `dist/`. The same late folding is enough
 * to drop a branch that only shows text, such as the hints of `auth/mockConstants` on the login
 * screens, so those use `MOCKS_BUNDLED &&` straight from here.
 */
import type { AuthService } from '../auth/types';

/** `mocksBundled(import.meta.env)` (`./mockMode`), written out so the bundler can fold it. */
export const MOCKS_BUNDLED: boolean =
  import.meta.env.VITE_USE_MOCKS === 'false'
    ? false
    : import.meta.env.VITE_USE_MOCKS
      ? true
      : import.meta.env.DEV;

/** Start MSW on `apiUrl`; does nothing in a bundle without the mocks. */
export async function startMockApi(apiUrl: string): Promise<void> {
  if (MOCKS_BUNDLED) {
    const { startMockWorker } = await import('../mocks/browser');
    await startMockWorker(apiUrl);
  }
}

/** The simulated login, or `null` in a bundle without the mocks. */
export async function loadMockAuth(): Promise<AuthService | null> {
  if (MOCKS_BUNDLED) {
    const { createMockAuth } = await import('../auth/mockAuth');
    return createMockAuth();
  }
  return null;
}
