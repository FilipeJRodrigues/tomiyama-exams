/**
 * #251, QA coverage: two sentences of "Versões seguintes" (frontend/AMPLIFY.md) that keep the
 * operator of a front-only commit from publishing by mistake, and that amplify-guide.test.ts
 * does not lock: the approval is rejected, and the reason of a previous change set does not count.
 */
import { expect, it } from 'vitest';

interface FsLike {
  readFileSync(path: string, encoding: 'utf8'): string;
}

interface UrlLike {
  fileURLToPath(url: string): string;
}

async function load<T>(specifier: string): Promise<T> {
  return (await import(/* @vite-ignore */ specifier)) as T;
}

async function frontOnlyParagraph(): Promise<string> {
  const fs = await load<FsLike>('node:fs');
  const url = await load<UrlLike>('node:url');
  const relative = '../../AMPLIFY.md';
  const guide = fs.readFileSync(url.fileURLToPath(new URL(relative, import.meta.url).href), 'utf8');
  const paragraphs = guide.split('\n\n').filter((text) => text.startsWith('Um commit só de front'));
  expect(paragraphs).toHaveLength(1);
  return paragraphs[0] ?? '';
}

it('tells the operator to reject the approval of a front-only commit (#251)', async () => {
  expect(await frontOnlyParagraph()).toMatch(/para na aprovação, que você rejeita\./);
});

it('does not accept the reason of the change set of a previous run (#251)', async () => {
  expect(await frontOnlyParagraph()).toMatch(
    /change set dessa mesma execução, não no de uma anterior\./,
  );
});
