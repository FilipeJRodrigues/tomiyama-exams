/**
 * #249, QA coverage: the bash blocks of the prod part of frontend/AMPLIFY.md that move the git
 * branch `prod` and start the job, run as written (only the placeholders are filled) in a
 * temporary repository with a local bare `origin` and a fake `aws`. A wrong commit, a stale
 * `main` or an unreachable GitHub must neither move the branch nor start a job, and a block must
 * not close the shell it is pasted into.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

interface FsLike {
  readFileSync(path: string, encoding: 'utf8'): string;
  existsSync(path: string): boolean;
  mkdtempSync(prefix: string): string;
  rmSync(path: string, options: { recursive: true; force: true; maxRetries: number }): void;
}

interface ChildProcessLike {
  spawnSync(
    command: string,
    args: string[],
    options: { input: string; encoding: 'utf8'; cwd: string },
  ): { error?: Error; stdout: string; stderr: string };
}

interface UrlLike {
  fileURLToPath(url: string): string;
}

/** Not a literal inside `new URL`: Vite would rewrite it. */
const GUIDE = '../../AMPLIFY.md';
/** On Windows a bare `bash` may be the WSL one, so Git Bash comes first. */
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
/** Every case starts git several times, which is slow on Windows. */
const TIMEOUT = 60_000;

/** Keeps the commits away from the configuration and the credentials of who runs the test. */
const PRELUDE = `
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_NAME=qa GIT_AUTHOR_EMAIL=qa@example.com
export GIT_COMMITTER_NAME=qa GIT_COMMITTER_EMAIL=qa@example.com
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
`;

/** `old` and `next` are on the main line, `inner` only inside a merged branch. */
const SETUP = `${PRELUDE}
git init -q --bare origin.git
git --git-dir=origin.git symbolic-ref HEAD refs/heads/main
git init -q work && cd work && git symbolic-ref HEAD refs/heads/main
git remote add origin ../origin.git
git commit -q --allow-empty -m old && git rev-parse HEAD
git checkout -q -b topic && git commit -q --allow-empty -m inner && git rev-parse HEAD
git checkout -q main && git merge -q --no-ff -m merge topic
git push -q origin main
git clone -q ../origin.git ../other && cd ../other
git commit -q --allow-empty -m next && git rev-parse HEAD
git push -q origin main
`;

async function load<T>(specifier: string): Promise<T> {
  return (await import(/* @vite-ignore */ specifier)) as T;
}

let fs: FsLike;
let childProcess: ChildProcessLike;
let root = '';
let blocks: string[] = [];
let old = '';
let inner = '';
/** Pushed from another clone: the `main` of the working clone does not have it. */
let next = '';

function bash(script: string) {
  const command = fs.existsSync(GIT_BASH) ? GIT_BASH : 'bash';
  const result = childProcess.spawnSync(command, ['-s'], {
    input: script,
    encoding: 'utf8',
    cwd: root,
  });
  expect(result.error).toBeUndefined();
  return result;
}

type BlockName = 'move' | 'publish' | 'goBack';

const MARKS: Record<BlockName, string> = {
  move: 'git push origin "$SHA:refs/heads/prod"',
  publish: 'amplify start-job',
  goBack: '--force-with-lease=',
};

interface Case {
  sha: string;
  oldSha?: string;
  /** Where `prod` is on the remote before the block; null when it does not exist. */
  prod: string | null;
  offline?: boolean;
  awsFails?: boolean;
}

/** Runs one block and tells where `prod` ended up and whether a job was requested. */
function run(name: BlockName, { sha, oldSha = '', prod, offline, awsFails }: Case) {
  const found = blocks.filter((body) => body.includes(MARKS[name]));
  expect(found).toHaveLength(1);
  const [block = ''] = found;
  const filled = block
    .replace(/^([ \t]*)SHA=".*"$/m, `$1SHA="${sha}"`)
    .replace(/^([ \t]*)OLD=".*"$/m, `$1OLD="${oldSha}"`)
    .replace(/^APP_ID=".*"$/m, 'APP_ID="d1fake"');
  expect(filled).toContain(`SHA="${sha}"`);

  const ref = 'git --git-dir=../origin.git';
  const { stdout, stderr } = bash(
    [
      PRELUDE,
      'cd work',
      prod === null
        ? `${ref} update-ref -d refs/heads/prod`
        : `${ref} update-ref refs/heads/prod ${prod}`,
      `git remote set-url origin ../${offline ? 'missing' : 'origin'}.git`,
      `aws() { echo "FAKE-AWS $*" >&2; ${awsFails ? 'return 255' : "printf '42\\r\\n'"}; }`,
      filled,
      'echo "SHELL-ALIVE"',
      `echo "PROD=$(${ref} rev-parse -q --verify refs/heads/prod)"`,
    ].join('\n'),
  );
  expect(stdout).toContain('SHELL-ALIVE');
  return {
    prod: /^PROD=(.*)$/m.exec(stdout)?.[1] || null,
    started: stderr.includes('FAKE-AWS amplify start-job'),
    stdout,
  };
}

beforeAll(async () => {
  fs = await load<FsLike>('node:fs');
  childProcess = await load<ChildProcessLike>('node:child_process');
  const os = await load<{ tmpdir(): string }>('node:os');
  const url = await load<UrlLike>('node:url');
  const guide = fs.readFileSync(url.fileURLToPath(new URL(GUIDE, import.meta.url).href), 'utf8');
  const prodPart = guide.slice(guide.indexOf('\n## App do prod\n'));
  blocks = [...prodPart.matchAll(/^[ \t]*```bash\n([\s\S]*?)^[ \t]*```$/gm)].map(
    ([, body = '']) => body,
  );
  root = fs.mkdtempSync(`${os.tmpdir()}/amplify-guide-`);
  const { stdout, stderr } = bash(SETUP);
  const shas = stdout.match(/^[0-9a-f]{40}$/gm) ?? [];
  expect([shas.length, stderr]).toEqual([3, expect.any(String)]);
  [old = '', inner = '', next = ''] = shas;
}, TIMEOUT);

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('prod blocks of frontend/AMPLIFY.md, run in a temporary repository (#249)', () => {
  it(
    'creates the branch, moves it forward with a stale local main, and never backwards',
    () => {
      expect(run('move', { sha: old, prod: null }).prod).toBe(old);
      expect(run('move', { sha: next, prod: old }).prod).toBe(next);
      expect(run('move', { sha: old, prod: next }).prod).toBe(next);
    },
    TIMEOUT,
  );

  it(
    'does not move the branch to an empty, short, unknown or inner commit, nor offline',
    () => {
      for (const sha of ['', next.slice(0, 7), 'a'.repeat(40), inner]) {
        const result = run('move', { sha, prod: old });
        expect([sha, result.prod]).toEqual([sha, old]);
        expect(result.stdout).toContain('a branch prod não mudou');
      }
      expect(run('move', { sha: next, prod: old, offline: true }).prod).toBe(old);
    },
    TIMEOUT,
  );

  it(
    'starts the job only when the remote branch is at the full SHA asked for',
    () => {
      const published = run('publish', { sha: next, prod: next });
      expect([published.started, published.stdout.includes('job: 42\n')]).toEqual([true, true]);
      const refused: Case[] = [
        { sha: next, prod: old },
        { sha: next, prod: null },
        { sha: '', prod: null },
        { sha: '', prod: next, offline: true },
        { sha: next.slice(0, 7), prod: next },
        { sha: next, prod: next, offline: true },
      ];
      for (const refusal of refused) {
        const result = run('publish', refusal);
        expect([refusal, result.started]).toEqual([refusal, false]);
        expect(result.stdout).toContain('nada foi publicado');
      }
    },
    TIMEOUT,
  );

  it(
    'shows no job number when start-job fails',
    () => {
      const { started, stdout } = run('publish', { sha: next, prod: next, awsFails: true });
      expect(started).toBe(true);
      expect(stdout).toMatch(/^job: $/m);
    },
    TIMEOUT,
  );

  it(
    'goes back only when the branch is still at OLD and the target is on the main line',
    () => {
      expect(run('goBack', { sha: old, oldSha: next, prod: next }).prod).toBe(old);
      const refused: Case[] = [
        { sha: old, oldSha: '', prod: next },
        { sha: old, oldSha: old, prod: next },
        { sha: '', oldSha: next, prod: next },
        { sha: inner, oldSha: next, prod: next },
        { sha: old, oldSha: next, prod: next, offline: true },
      ];
      for (const refusal of refused) {
        expect([refusal, run('goBack', refusal).prod]).toEqual([refusal, next]);
      }
    },
    TIMEOUT,
  );
});
