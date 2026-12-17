/**
 * #132: the site published by Amplify (`VITE_USE_MOCKS=false`) and the CI build (without the
 * variable) leave the mock code out of `dist/`: no `mockServiceWorker.js`, no chunk of
 * `src/mocks/`, `auth/mockAuth`, `auth/mockConstants` or `msw`, and none of their texts.
 *
 * Runs the real `vite build` (a few seconds) into a temporary folder, with an empty `envDir`
 * so `frontend/.env.local` does not count. The build with `VITE_USE_MOCKS=true`, which keeps
 * all of it, is checked by hand (report of #132).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

interface FsLike {
  mkdtempSync(prefix: string): string;
  mkdirSync(path: string, options: { recursive: true }): unknown;
  readdirSync(path: string, options: { recursive: true }): string[];
  readFileSync(path: string, encoding: 'utf8'): string;
  rmSync(path: string, options: { recursive: true; force: true }): void;
}
interface PathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
  dirname(path: string): string;
}
interface OsLike {
  tmpdir(): string;
}
interface UrlLike {
  fileURLToPath(url: string): string;
}
interface ViteLike {
  build(config: Record<string, unknown>): Promise<unknown>;
}

async function load<T>(specifier: string): Promise<T> {
  return (await import(/* @vite-ignore */ specifier)) as T;
}

/** Texts that only exist in the mock code (all present in `src/`, checked below). */
const MOCK_TEXTS: [source: string, text: string][] = [
  ['src/auth/mockConstants.ts', "'temporaria'"],
  ['src/auth/mockConstants.ts', "'master@example.com'"],
  ['src/auth/mockConstants.ts', "'mock-examiner'"],
  ['src/auth/mockAuth.ts', "'tomiyama.mock-session'"],
  ['src/mocks/data.ts', "'Ana Souza'"],
  ['src/mocks/data.ts', "'Sensei Simulado'"],
  ['src/mocks/browser.ts', 'setupWorker'],
];
const MOCK_FILES = /mockServiceWorker|browser-|mockAuth|mockConstants|mockToken|msw/;

describe.each([
  ['the Amplify build (VITE_USE_MOCKS=false)', 'false'],
  ['the CI build, without the variable', undefined],
])('%s has no mock code in dist/ (#132)', (_case, useMocks) => {
  let fs: FsLike;
  let path: PathLike;
  let frontend: string;
  let tmp: string;
  let outDir: string;
  let files: string[] = [];
  let scripts = '';

  beforeAll(async () => {
    fs = await load<FsLike>('node:fs');
    path = await load<PathLike>('node:path');
    const os = await load<OsLike>('node:os');
    const url = await load<UrlLike>('node:url');
    const vite = await load<ViteLike>('vite');
    // Not `new URL('../..', import.meta.url)`: Vite rewrites that into a served URL.
    frontend = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tomiyama-build-'));
    outDir = path.join(tmp, 'dist');
    const envDir = path.join(tmp, 'env');
    fs.mkdirSync(envDir, { recursive: true });

    vi.stubEnv('VITE_USE_MOCKS', useMocks);
    vi.stubEnv('NODE_ENV', 'production');
    try {
      await vite.build({
        root: frontend,
        configFile: path.join(frontend, 'vite.config.ts'),
        envDir,
        mode: 'production',
        logLevel: 'silent',
        build: { outDir, emptyOutDir: true },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    files = fs.readdirSync(outDir, { recursive: true }).map((file) => file.replaceAll('\\', '/'));
    scripts = files
      .filter((file) => file.endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(outDir, file), 'utf8'))
      .join('\n');
  }, 120_000);

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('builds the site', () => {
    expect(files).toContain('index.html');
    expect(files.some((file) => /^assets\/index-.+\.js$/.test(file))).toBe(true);
    expect(files.some((file) => /^assets\/cognitoAuth-.+\.js$/.test(file))).toBe(true);
  });

  it('no mockServiceWorker.js and no chunk of the mocks', () => {
    expect(files.filter((file) => MOCK_FILES.test(file))).toEqual([]);
  });

  it('none of the texts of the mock code', () => {
    for (const [source, text] of MOCK_TEXTS) {
      expect(fs.readFileSync(path.join(frontend, source), 'utf8')).toContain(text);
      const bare = text.replaceAll("'", '');
      expect([bare, scripts.includes(bare)]).toEqual([bare, false]);
    }
  });
});
