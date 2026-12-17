/**
 * #132: the Vite plugin of `vite.config.ts` that leaves `public/mockServiceWorker.js` out of a
 * build without the mocks. The real build is in `build-without-mocks.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';

import type { MockSwitch } from '../../src/app/mockMode';
import {
  LOOSE_MOCKS_OFF_WARNING,
  MOCK_WORKER_FILE,
  mockWorkerPlugin,
} from '../../scripts/mockWorker';

const OUT_DIR = 'C:/projeto/frontend/dist';

/** Run the plugin as `vite build` does: resolved config, then the written bundle. */
async function build(env: MockSwitch, output: { dir?: string } = { dir: OUT_DIR }) {
  const remove = vi.fn<(dir: string, file: string) => Promise<void>>(() => Promise.resolve());
  const warn = vi.fn<(message: string) => void>();
  const plugin = mockWorkerPlugin({ remove });
  plugin.configResolved({ env, logger: { warn } });
  await plugin.writeBundle(output);
  return { plugin, remove, warn };
}

describe('mockWorkerPlugin (#132)', () => {
  it('only runs in the build: `npm run dev` serves public/ as it is', () => {
    expect(mockWorkerPlugin({ remove: () => Promise.resolve() }).apply).toBe('build');
  });

  it.each<[string, MockSwitch]>([
    ['the Amplify build (VITE_USE_MOCKS=false)', { VITE_USE_MOCKS: 'false', DEV: false }],
    ['the CI build, without the variable', { DEV: false }],
    ['a build with the variable empty', { VITE_USE_MOCKS: '', DEV: false }],
  ])('deletes the worker copied into dist/ in %s', async (_case, env) => {
    const { remove, warn } = await build(env);
    expect(remove).toHaveBeenCalledExactlyOnceWith(OUT_DIR, MOCK_WORKER_FILE);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each<[string, MockSwitch]>([
    ['a build with VITE_USE_MOCKS=true', { VITE_USE_MOCKS: 'true', DEV: false }],
    ['a build in development mode, without the variable', { DEV: true }],
  ])('keeps the worker in %s, where the mock code registers it', async (_case, env) => {
    const { remove, warn } = await build(env);
    expect(remove).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the worker and warns when the mocks are off but not exactly false', async () => {
    const marker = 'MARCADOR_QA_132';
    const { remove, warn } = await build({ VITE_USE_MOCKS: marker, DEV: false });
    expect(remove).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(LOOSE_MOCKS_OFF_WARNING);
    expect(LOOSE_MOCKS_OFF_WARNING).toContain('Use VITE_USE_MOCKS=false.');
    expect(LOOSE_MOCKS_OFF_WARNING).not.toContain(marker);
  });

  it('does nothing when the build writes no folder', async () => {
    const { remove } = await build({ VITE_USE_MOCKS: 'false', DEV: false }, {});
    expect(remove).not.toHaveBeenCalled();
  });

  it('deletes the file MSW registers by default, the one kept in public/', () => {
    expect(MOCK_WORKER_FILE).toBe('mockServiceWorker.js');
  });
});
