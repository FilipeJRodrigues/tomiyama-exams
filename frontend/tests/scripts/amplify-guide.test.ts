/**
 * #249: frontend/AMPLIFY.md has one part per Amplify app, dev and prod, each in its own AWS
 * project. A command copied from one part runs in the project of the profile it carries, so the
 * guide is locked here: every `aws` command of the prod part targets the prod project, every one
 * of the dev part the dev project; the prod part turns the auto build off and publishes the tip of
 * the git branch `prod`, moved to the chosen commit; the variables match scripts/deployEnv.ts; the rewrite rule stays a single JSON block
 * (read by deployEnv.qa.test.ts); and the files that point to the guide still do.
 */
import { describe, expect, it } from 'vitest';

import { checkDeployEnv, type DeployEnvName } from '../../scripts/deployEnv';

interface FsLike {
  readFileSync(path: string, encoding: 'utf8'): string;
  existsSync(path: string): boolean;
}

interface UrlLike {
  fileURLToPath(url: string): string;
}

async function load<T>(specifier: string): Promise<T> {
  return (await import(/* @vite-ignore */ specifier)) as T;
}

/** Absolute path of a file, relative to this test (not a literal: Vite would rewrite it). */
async function localPath(relative: string): Promise<string> {
  const url = await load<UrlLike>('node:url');
  return url.fileURLToPath(new URL(relative, import.meta.url).href);
}

async function read(relative: string): Promise<string> {
  const fs = await load<FsLike>('node:fs');
  return fs.readFileSync(await localPath(relative), 'utf8');
}

const GUIDE = '../../AMPLIFY.md';
const DEV_HEADING = '## App do dev';
const PROD_HEADING = '## App do prod';

/** One entry per name of `DeployEnvName`: a name added there breaks the typecheck here. */
const DEPLOY_ENV_NAMES = Object.keys({
  VITE_USE_MOCKS: true,
  VITE_API_URL: true,
  VITE_COGNITO_USER_POOL_ID: true,
  VITE_COGNITO_CLIENT_ID: true,
} satisfies Record<DeployEnvName, true>);

/** Fenced code blocks (also indented ones, inside list items). */
const FENCE = /^[ \t]*```[a-z]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;

/** The guide cut at its two parts; `intro` is what comes before the dev part. */
async function guideParts() {
  const guide = await read(GUIDE);
  const headings = [...guide.replace(FENCE, '').matchAll(/^## .*$/gm)].map(([line]) => line);
  expect(headings).toEqual([DEV_HEADING, PROD_HEADING]);
  const dev = guide.indexOf(`\n${DEV_HEADING}\n`);
  const prod = guide.indexOf(`\n${PROD_HEADING}\n`);
  return {
    guide,
    intro: guide.slice(0, dev),
    dev: guide.slice(dev, prod),
    prod: guide.slice(prod),
  };
}

/**
 * Every `aws` command of a markdown text: each line of a fenced block from `aws` on (with the
 * `\` continuations joined), and each inline code span that starts with `aws`. The prose names a
 * command without the `aws` prefix (`start-job`), so anything written as `aws ...` must be
 * complete.
 */
function awsCommands(markdown: string): string[] {
  const commands: string[] = [];
  for (const [, body = ''] of markdown.matchAll(FENCE)) {
    for (const line of body.replace(/\\\n\s*/g, ' ').split('\n')) {
      const start = line.search(/(?<![\w-])aws\s/);
      if (start >= 0) commands.push(line.slice(start).trim());
    }
  }
  for (const [, span = ''] of markdown.replace(FENCE, '').matchAll(/`([^`\n]+)`/g)) {
    if (/^aws\s/.test(span)) commands.push(span);
  }
  return commands;
}

/** The dev profile alone, not the prefix of `tomiyama-prod`. */
const DEV_PROFILE = /--profile tomiyama(?![\w-])/;
const DEV_NAMES = /tomiyama-dev|tomiyama-cd-dev|cd-tomiyama-dev/;

describe('frontend/AMPLIFY.md, dev and prod apps (#249)', () => {
  it('keeps the commands inside the two parts, none in the introduction', async () => {
    const { intro } = await guideParts();
    expect(awsCommands(intro)).toEqual([]);
  });

  it('writes every aws command of the prod part in full, for the prod project and region', async () => {
    const { prod } = await guideParts();
    const commands = awsCommands(prod);
    expect(commands.length).toBeGreaterThanOrEqual(10);
    for (const command of commands) {
      expect([command, command.includes('--region us-east-2 --profile tomiyama-prod')]).toEqual([
        command,
        true,
      ]);
      expect([command, DEV_PROFILE.test(command) || DEV_NAMES.test(command)]).toEqual([
        command,
        false,
      ]);
    }
  });

  it('never shows the dev profile anywhere in the prod part, prose included', async () => {
    const { prod } = await guideParts();
    expect(prod).not.toMatch(DEV_PROFILE);
  });

  it('sends every aws command of the dev part to the dev project', async () => {
    const { dev } = await guideParts();
    const commands = awsCommands(dev);
    expect(commands.length).toBeGreaterThanOrEqual(4);
    for (const command of commands) {
      expect([command, DEV_PROFILE.test(command), command.includes('--region us-east-2')]).toEqual([
        command,
        true,
        true,
      ]);
      expect([command, command.includes('tomiyama-prod')]).toEqual([command, false]);
    }
  });

  it('turns the auto build off in the prod part, checks it, and never turns it on', async () => {
    const { guide, prod } = await guideParts();
    const commands = awsCommands(prod);
    expect(
      commands.some((command) =>
        /^aws amplify update-branch .*--branch-name prod .*--no-enable-auto-build/.test(command),
      ),
    ).toBe(true);
    expect(
      commands.some((command) =>
        /^aws amplify get-branch .*--query branch\.enableAutoBuild/.test(command),
      ),
    ).toBe(true);
    for (const command of awsCommands(guide)) {
      expect([command, /(?<![\w-])--enable-auto-build/.test(command)]).toEqual([command, false]);
    }
  });

  it('publishes the prod front only as a RELEASE of the prod branch', async () => {
    const { prod } = await guideParts();
    const publishes = awsCommands(prod).filter((command) => command.includes(' start-job '));
    expect(publishes.length).toBeGreaterThan(0);
    for (const command of publishes) {
      expect([command, command.includes('--branch-name prod --job-type RELEASE')]).toEqual([
        command,
        true,
      ]);
    }
  });

  it('never relies on --commit-id, which AWS does not document as choosing the build', async () => {
    const { guide } = await guideParts();
    for (const command of awsCommands(guide)) {
      expect([command, command.includes('--commit-id')]).toEqual([command, false]);
    }
  });

  it('names only the prod branch in the commands and the domain of the prod part', async () => {
    const { prod } = await guideParts();
    for (const command of awsCommands(prod).filter((text) => text.includes('--branch-name'))) {
      expect([command, /--branch-name prod(?![\w-])/.test(command)]).toEqual([command, true]);
    }
    expect(prod).toContain('https://prod.<appid>.amplifyapp.com');
    expect(prod).not.toContain('https://main.');
  });

  it('moves the prod branch only to a commit of main, and forces it only to go back', async () => {
    const { prod } = await guideParts();
    const blocks = [...prod.matchAll(FENCE)].map(([, body = '']) => body);
    const pushes = blocks.filter((body) => body.includes('git push'));
    expect(pushes).toHaveLength(2);
    for (const body of pushes) {
      const check = body.indexOf('git rev-list --first-parent origin/main | grep -qxF "$SHA"');
      expect(check).toBeGreaterThanOrEqual(0);
      expect(body.indexOf('git push')).toBeGreaterThan(check);
      expect(body).toContain('origin "$SHA:refs/heads/prod"');
    }
    const forced = blocks.filter((body) => /--force|git push (-f|.* \+)/.test(body));
    expect(forced).toHaveLength(1);
    expect(forced[0]).toContain('--force-with-lease="refs/heads/prod:$OLD"');
    expect(prod.indexOf(forced[0] ?? '')).toBeGreaterThan(prod.indexOf('### Voltar uma versão'));
  });

  it('starts the prod job only when the prod branch is at the chosen commit', async () => {
    const { prod } = await guideParts();
    const [block = ''] = [...prod.matchAll(FENCE)]
      .map(([, body = '']) => body)
      .filter((body) => body.includes('amplify start-job'));
    const check = block.indexOf('if [ -n "$SHA" ] && [ "$REMOTE" = "$SHA" ]; then');
    expect(block).toContain('git ls-remote origin refs/heads/prod');
    // A refused publish must not leave the job of the previous one in the terminal.
    expect(block).toMatch(/^JOB_ID=$/m);
    expect(check).toBeGreaterThanOrEqual(0);
    expect(block.indexOf('amplify start-job')).toBeGreaterThan(check);
  });

  it('shows how to publish the dev front by hand, now that its auto build is off', async () => {
    const { guide, dev } = await guideParts();
    expect(guide).not.toMatch(/a cada push no `main`/);
    expect(dev).toMatch(/build automático do app do dev está desligado/);
    expect(
      awsCommands(dev).some((command) =>
        /^aws amplify start-job .*--branch-name main --job-type RELEASE/.test(command),
      ),
    ).toBe(true);
  });

  it('lists in the dev table exactly the variables of scripts/deployEnv.ts, once', async () => {
    const { guide, dev } = await guideParts();
    const rows = (markdown: string) =>
      [...markdown.matchAll(/^[ \t]*\| `(VITE_\w+)`\s*\|\s*([^|]+?)\s*\|/gm)].map(
        ([, name = '', value = '']) => ({ name, value }),
      );
    const fromChecks = checkDeployEnv({}).map((problem) => problem.split(' ')[0]);
    expect([...fromChecks].sort()).toEqual([...DEPLOY_ENV_NAMES].sort());
    expect(
      rows(dev)
        .map(({ name }) => name)
        .sort(),
    ).toEqual([...DEPLOY_ENV_NAMES].sort());
    expect(rows(dev).find(({ name }) => name === 'VITE_USE_MOCKS')?.value).toBe('`false`');
    expect(rows(guide)).toHaveLength(DEPLOY_ENV_NAMES.length);
  });

  it('keeps a single rewrite rule, in the dev part, which the prod part only refers to', async () => {
    const { guide, dev, prod } = await guideParts();
    expect(guide.match(/^[ \t]*```json[ \t]*$/gm)).toHaveLength(1);
    expect(dev).toMatch(/^[ \t]*```json[ \t]*$/m);
    expect(prod).not.toContain('</^');
    expect(prod).toMatch(/passo 7 do dev/);
  });

  it('links only to files and headings that exist', async () => {
    const fs = await load<FsLike>('node:fs');
    const { guide } = await guideParts();
    const slugs = (markdown: string) =>
      new Set(
        [...markdown.replace(FENCE, '').matchAll(/^#{1,6} (.+)$/gm)].map(([, text = '']) =>
          text
            .trim()
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s_-]/gu, '')
            .replace(/\s/g, '-'),
        ),
      );
    const links = [...guide.matchAll(/\]\(([^)\s]+)\)/g)]
      .map(([, target = '']) => target)
      .filter((target) => !/^[a-z]+:/.test(target));
    expect(links.length).toBeGreaterThan(5);
    for (const target of links) {
      const [file = '', anchor] = target.split('#');
      const relative = file === '' ? GUIDE : `../../${file}`;
      expect([target, fs.existsSync(await localPath(relative))]).toEqual([target, true]);
      if (anchor !== undefined) {
        const headings = slugs(await read(relative));
        expect([target, headings.has(decodeURIComponent(anchor))]).toEqual([target, true]);
      }
    }
  });

  it('says, before the first block of each part, that the blocks run in Git Bash (#251)', async () => {
    const { dev, prod } = await guideParts();
    const NOTICE =
      /Os blocos de comando desta parte são de bash:\**\s+no Windows, rode-os no Git Bash; no Linux e no macOS, no `bash`\./;
    for (const [part, text] of Object.entries({ dev, prod })) {
      const notice = text.search(NOTICE);
      const firstBlock = text.search(/^[ \t]*```/m);
      expect([part, notice >= 0, firstBlock > notice]).toEqual([part, true, true]);
    }
    // In the prod part, whoever starts there sees it before the first subsection, with the reason.
    const opening = prod.slice(0, prod.indexOf('\n### '));
    const [paragraph = ''] = opening.split('\n\n').filter((text) => NOTICE.test(text));
    expect(paragraph).toMatch(
      /No PowerShell, vários deles dão erro de sintaxe, entre eles os de mover a branch, publicar e voltar uma versão\./,
    );
  });

  it('repeats in "Publicar" of the prod part, before its steps, that the blocks are bash (#251)', async () => {
    // backend/README.md links straight to #publicar, past the notice that opens the prod part.
    const { prod } = await guideParts();
    const start = prod.indexOf('\n### Publicar\n');
    expect(start).toBeGreaterThanOrEqual(0);
    const section = prod.slice(start, prod.indexOf('\n### ', start + 1));
    const reminder = section.search(
      /^\*\*Os blocos usados aqui são de bash:\*\* no Windows, rode-os no Git Bash, não no PowerShell\.$/m,
    );
    expect(reminder).toBeGreaterThanOrEqual(0);
    // Step 1 already sends the reader to a block of another section.
    expect(section.search(/^1\. /m)).toBeGreaterThan(reminder);
    expect(section.search(/^[ \t]*```/m)).toBeGreaterThan(reminder);
  });

  it('publishes a front-only commit only if the Build of that same run passed (#251)', async () => {
    const { prod } = await guideParts();
    const start = prod.indexOf('\n### Versões seguintes\n');
    expect(start).toBeGreaterThanOrEqual(0);
    const section = prod.slice(start, prod.indexOf('\n### ', start + 1)).trim();
    const paragraphs = section.split('\n\n').filter((text) => /^Um commit só de front/.test(text));
    expect(paragraphs).toHaveLength(1);
    const [paragraph = ''] = paragraphs;
    // Both conditions come before the go-ahead, and point to the backend section with the command.
    expect(paragraph).toMatch(
      /Antes de publicar o front com esse commit, confirme duas coisas, [^:]*\(\.\.\/backend\/README\.md#deploys-seguintes-no-prod\): o `Build` da esteira do prod passou nessa execução, e o motivo é só a falta de mudanças no change set dessa mesma execução/,
    );
    expect(paragraph).toMatch(/Se o `Build` falhou, ou com qualquer outro motivo, não publique\.$/);
    // The command stays in one place, the backend README.
    expect(prod).not.toContain('describe-change-set');
  });

  it('is cited by the root README, the .env.example and the build check', async () => {
    const readme = await read('../../../README.md');
    const line = readme.split('\n').find((text) => text.includes('(frontend/AMPLIFY.md)'));
    expect(line).toMatch(/\bdev\b.*\bprod\b/);
    expect(await read('../../.env.example')).toContain('frontend/AMPLIFY.md');
    expect(await read('../../scripts/check-deploy-env.ts')).toContain('frontend/AMPLIFY.md');
  });
});
