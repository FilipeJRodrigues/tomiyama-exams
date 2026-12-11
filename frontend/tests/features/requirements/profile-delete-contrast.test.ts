/**
 * Contrast (§ 6.7: 4.5:1 for text) of the colors "Excluir perfil" brings to the requirements screen
 * (#144, step 4c-2), in both themes, on the page (the screen does not put the actions on a card)
 * and in the dialog (the body color too): "Excluir" (`light` red, with hover), "Excluir perfil" in
 * the dialog (`filled` red.9, with hover), the refusal in the dialog (`light` red Alert) and the
 * notices of the deletion (`light` green Alert), resolved with the theme of the app.
 */
import {
  DEFAULT_THEME,
  defaultCssVariablesResolver,
  mergeMantineTheme,
  type MantineTheme,
} from '@mantine/core';
import { describe, expect, it } from 'vitest';

import { contrastRatio, cssVariablesResolver, theme } from '../../../src/app/theme';

type Scheme = 'light' | 'dark';

const appTheme: MantineTheme = mergeMantineTheme(DEFAULT_THEME, theme);

function variables(scheme: Scheme): Record<string, string> {
  const base = defaultCssVariablesResolver(appTheme);
  const app = cssVariablesResolver(appTheme);
  return { ...base.variables, ...base[scheme], ...app.variables, ...app[scheme] };
}

function resolve(value: string, vars: Record<string, string>, depth = 0): string {
  const match = /^var\((--[\w-]+)\)$/.exec(value.trim());
  if (!match) return value.trim();
  const name = match[1] ?? '';
  const next = vars[name];
  if (next === undefined || depth > 10) throw new Error(`Variável sem valor: ${name}`);
  return resolve(next, vars, depth + 1);
}

function channels(color: string): [number, number, number, number] {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color);
  if (hex) {
    const short = hex[1] ?? '';
    const d = short.length === 3 ? short.replace(/./g, (c) => c + c) : short;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(d.slice(i, i + 2), 16));
    return [r ?? 0, g ?? 0, b ?? 0, 1];
  }
  const fn = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/i.exec(color);
  if (fn) return [Number(fn[1]), Number(fn[2]), Number(fn[3]), fn[4] ? Number(fn[4]) : 1];
  throw new Error(`Cor não reconhecida: ${color}`);
}

/** Composes a possibly translucent color over an opaque background. */
function over(color: string, background: string): string {
  const [r, g, b, a] = channels(color);
  const [br, bg, bb] = channels(background);
  const mix = (top: number, bottom: number) => Math.round(top * a + bottom * (1 - a));
  return `rgb(${String(mix(r, br))}, ${String(mix(g, bg))}, ${String(mix(b, bb))})`;
}

describe.each<Scheme>(['light', 'dark'])('"Excluir perfil" contrast, %s theme', (scheme) => {
  const vars = variables(scheme);
  const r = (value: string) => resolve(value, vars);
  const body = r('var(--mantine-color-body)');

  it.each([
    { variant: 'light', color: 'red', where: '"Excluir", under the select' },
    { variant: 'filled', color: 'red.9', where: '"Excluir perfil", in the dialog' },
  ] as const)('$variant $color ($where), with hover', ({ variant, color }) => {
    const v = appTheme.variantColorResolver({ color, theme: appTheme, variant });
    expect(contrastRatio(r(v.color), over(r(v.background), body))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(r(v.color), over(r(v.hover), body))).toBeGreaterThanOrEqual(4.5);
  });

  it.each([
    { color: 'red', where: 'the refusal in the dialog' },
    { color: 'green', where: 'the notices of the deletion' },
  ] as const)('light $color Alert ($where): its text on its background', ({ color }) => {
    const v = appTheme.variantColorResolver({ color, theme: appTheme, variant: 'light' });
    const background = over(r(v.background), body);
    // The title takes the color of the variant; the message, the text of the page.
    expect(contrastRatio(r(v.color), background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(r('var(--mantine-color-text)'), background)).toBeGreaterThanOrEqual(4.5);
  });

  it('the line of the limit (the text of the page) on the page', () => {
    expect(contrastRatio(r('var(--mantine-color-text)'), body)).toBeGreaterThanOrEqual(4.5);
  });
});
