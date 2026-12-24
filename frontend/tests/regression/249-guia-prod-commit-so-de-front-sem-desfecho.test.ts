/**
 * Erro: "Publicar", em frontend/AMPLIFY.md, só deixa publicar no prod "depois que a execução
 * terminou bem". Num commit só de front isso pode nunca acontecer: segundo "Quando não há
 * mudanças", em backend/README.md, a ação do change set pode falhar e, se passar, a aprovação é
 * rejeitada. O parágrafo "Um commit só de front" manda publicar, mas não avisa desse desfecho.
 * Esperado: o parágrafo diz que, nesse caso, a execução parada (falha ou rejeição por falta de
 * mudanças) é normal e não impede de publicar o front.
 * Issue: #249
 */
import { describe, expect, it } from 'vitest';

interface FsLike {
  readFileSync(path: string, encoding: 'utf8'): string;
}

interface UrlLike {
  fileURLToPath(url: string): string;
}

/** Not a literal inside `new URL`: Vite would rewrite it. */
const GUIDE = '../../AMPLIFY.md';

async function load<T>(specifier: string): Promise<T> {
  return (await import(/* @vite-ignore */ specifier)) as T;
}

describe('front-only commit in the prod part of frontend/AMPLIFY.md (#249)', () => {
  it('says that the pipeline run may fail or be rejected for lack of changes', async () => {
    const fs = await load<FsLike>('node:fs');
    const url = await load<UrlLike>('node:url');
    const path = url.fileURLToPath(new URL(GUIDE, import.meta.url).href);
    const paragraphs = fs
      .readFileSync(path, 'utf8')
      .split('\n\n')
      .filter((text) => text.includes('Um commit só de front'));
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]).toMatch(/falh|rejeit|FAILED/i);
  });
});
