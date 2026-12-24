/**
 * Erro: no bloco de "Publicar" de frontend/AMPLIFY.md (parte do prod), com o SHA vazio e a
 * leitura da branch `prod` falhando (GitHub fora do ar, sem acesso), as duas variáveis ficam
 * vazias, `[ "$REMOTE" = "$SHA" ]` dá verdadeiro e o `start-job` do prod roda.
 * Esperado: o que o guia diz do bloco, "só começa o job se a branch `prod`, no GitHub, estiver no
 * commit pedido". Sem commit pedido, ou sem a leitura da branch, nada é publicado.
 * Issue: #249
 */
import { describe, expect, it } from 'vitest';

interface FsLike {
  readFileSync(path: string, encoding: 'utf8'): string;
  existsSync(path: string): boolean;
}

interface UrlLike {
  fileURLToPath(url: string): string;
}

interface ChildProcessLike {
  spawnSync(
    command: string,
    args: string[],
    options: { input: string; encoding: 'utf8' },
  ): { error?: Error; stdout: string; stderr: string };
}

/** Not a literal inside `new URL`: Vite would rewrite it. */
const GUIDE = '../../AMPLIFY.md';

async function load<T>(specifier: string): Promise<T> {
  return (await import(/* @vite-ignore */ specifier)) as T;
}

/** On Windows a bare `bash` may be the WSL one, so Git Bash comes first. */
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const FULL_SHA = 'a'.repeat(40);

/** The publish block of the guide, run in bash with fake `git` and `aws` functions. */
async function publish(sha: string, fakeGit: string) {
  const fs = await load<FsLike>('node:fs');
  const url = await load<UrlLike>('node:url');
  const childProcess = await load<ChildProcessLike>('node:child_process');

  const path = url.fileURLToPath(new URL(GUIDE, import.meta.url).href);
  const guide = fs.readFileSync(path, 'utf8');
  const blocks = [...guide.matchAll(/^```bash\n([\s\S]*?)^```$/gm)]
    .map(([, body = '']) => body)
    .filter((body) => body.includes('amplify start-job') && body.includes('--branch-name prod'));
  expect(blocks).toHaveLength(1);
  const [block = ''] = blocks;
  expect(block).toContain('SHA="<sha completo>"');

  const script = [
    `git() { ${fakeGit}; }`,
    'aws() { echo "FAKE-AWS $*" >&2; echo 42; }',
    block
      .replace('SHA="<sha completo>"', `SHA="${sha}"`)
      .replace('APP_ID="<appid>"', 'APP_ID="d1fake"'),
  ].join('\n');
  const bash = fs.existsSync(GIT_BASH) ? GIT_BASH : 'bash';
  const result = childProcess.spawnSync(bash, ['-s'], { input: script, encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  return { started: result.stderr.includes('FAKE-AWS amplify start-job'), stdout: result.stdout };
}

describe('publish block of the prod part of frontend/AMPLIFY.md (#249)', () => {
  it('starts the job when the prod branch is at the chosen commit', async () => {
    const { started, stdout } = await publish(
      FULL_SHA,
      `printf '%s\\trefs/heads/prod\\n' ${FULL_SHA}`,
    );
    expect(started).toBe(true);
    expect(stdout).toContain('job: 42');
  });

  it('does not start the job when the branch cannot be read', async () => {
    expect((await publish(FULL_SHA, 'return 128')).started).toBe(false);
  });

  it('does not start the job with an empty SHA when the branch cannot be read', async () => {
    expect((await publish('', 'return 128')).started).toBe(false);
  });
});
