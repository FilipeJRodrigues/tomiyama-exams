/**
 * Vite plugin that keeps MSW's worker out of a build without the mocks.
 *
 * `public/mockServiceWorker.js` stays in the repository: `npm run dev` serves it from there, and
 * MSW updates it there on `npm install` (`msw.workerDirectory` in package.json). Vite copies all
 * of `public/` into `dist/`, so the plugin deletes the copy once the bundle is written, unless
 * the bundle carries the mocks (`mocksBundled`, the rule of `MOCKS_BUNDLED`): the worker goes to
 * the site only with the code that registers it.
 *
 * No Node import: `vite.config.ts` passes the file removal, so the tests import it as is.
 */
import { mocksBundled, mocksRequested, type MockSwitch } from '../src/app/mockMode.ts';

export const MOCK_WORKER_FILE = 'mockServiceWorker.js';

export const LOOSE_MOCKS_OFF_WARNING =
  'VITE_USE_MOCKS desliga os mocks, mas não é exatamente false: o código simulado (MSW, login e dados simulados) e o mockServiceWorker.js continuam no build, sem uso. Use VITE_USE_MOCKS=false.';

export interface MockWorkerPluginOptions {
  /** Delete `file` inside `dir`; must not fail when the file is missing. */
  remove: (dir: string, file: string) => Promise<void>;
}

/** The part of Vite's resolved config the plugin reads. */
export interface MockWorkerConfig {
  /** What the bundle gets as `import.meta.env`, `DEV` included. */
  env: MockSwitch;
  logger: { warn: (message: string) => void };
}

export function mockWorkerPlugin({ remove }: MockWorkerPluginOptions) {
  let keepWorker = true;
  return {
    name: 'tomiyama:mock-worker',
    // `npm run dev` serves `public/` as it is.
    apply: 'build' as const,
    configResolved(config: MockWorkerConfig) {
      keepWorker = mocksBundled(config.env);
      if (keepWorker && !mocksRequested(config.env)) config.logger.warn(LOOSE_MOCKS_OFF_WARNING);
    },
    // After Vite has copied `public/` (at the start of the output) and written the bundle.
    async writeBundle(options: { dir?: string | undefined }) {
      if (keepWorker || !options.dir) return;
      await remove(options.dir, MOCK_WORKER_FILE);
    },
  };
}
