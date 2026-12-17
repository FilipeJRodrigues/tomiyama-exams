/**
 * Cobertura do qa-frontend do #112: o auxiliar `tests/computedCss.ts` lê o `!important` das
 * regras e o do estilo inline com `=== true` desde o postcss 8.5.35 (o tipo virou
 * `boolean | undefined`). Os testes de tela só passam pelo `!important` das regras (o hover do
 * cartão de aluno), e nenhum passava pelo do estilo inline: trocar a leitura inline por `false`
 * não quebrava nada. Aqui a cascata do auxiliar fica presa nos quatro casos.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { loadStyles, Styles } from './computedCss';

const added: Element[] = [];

function page(css: string, inline: string): HTMLElement {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
  const element = document.createElement('div');
  element.id = 'qa112-alvo';
  element.setAttribute('style', inline);
  document.body.append(element);
  added.push(style, element);
  return element;
}

async function colorOf(element: Element): Promise<string | undefined> {
  const styles = await Styles.now();
  return styles.declared(element, ['color'])?.value;
}

beforeAll(async () => {
  await loadStyles();
});

afterEach(() => {
  for (const element of added.splice(0)) element.remove();
});

describe('computedCss: !important na cascata', () => {
  it('regra com !important vence o estilo inline sem !important', async () => {
    const element = page('#qa112-alvo { color: #111111 !important; }', 'color: #222222');
    expect(await colorOf(element)).toBe('#111111');
  });

  it('regra sem !important perde para o estilo inline', async () => {
    const element = page('#qa112-alvo { color: #111111; }', 'color: #222222');
    expect(await colorOf(element)).toBe('#222222');
  });

  it('estilo inline com !important vence a regra com !important', async () => {
    const element = page('#qa112-alvo { color: #111111 !important; }', 'color: #222222 !important');
    expect(await colorOf(element)).toBe('#222222');
  });

  it('no inline, a declaração com !important vence a de depois sem ele', async () => {
    const element = page(
      '#qa112-alvo { color: #111111; }',
      'color: #333333 !important; color: #444444',
    );
    expect(await colorOf(element)).toBe('#333333');
  });

  it('regra posterior sem !important não vence a anterior com !important', async () => {
    const element = page(
      '#qa112-alvo { color: #111111 !important; } #qa112-alvo { color: #555555; }',
      '',
    );
    expect(await colorOf(element)).toBe('#111111');
  });
});
