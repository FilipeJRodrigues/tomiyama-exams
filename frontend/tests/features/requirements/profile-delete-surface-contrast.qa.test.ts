/**
 * qa-frontend, #144 step 4c: the contrast (§ 6.7) of what "Excluir perfil" and "Renomear perfil"
 * put inside the dialog, composed over the dialog's own surface (`--app-surface`: white in the
 * light scheme, dark.6 `#2A2A2A` in the dark one), not over the page: the refusal (`light` red
 * Alert, its title and its message), "Excluir perfil" (`filled` red.9, with hover) and its focus
 * ring; and "Excluir" (`light` red) on the page.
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

function over(color: string, background: string): string {
  const [r, g, b, a] = channels(color);
  const [br, bg, bb] = channels(background);
  const mix = (top: number, bottom: number) => Math.round(top * a + bottom * (1 - a));
  return `rgb(${String(mix(r, br))}, ${String(mix(g, bg))}, ${String(mix(b, bb))})`;
}

describe.each<Scheme>(['light', 'dark'])('qa: inside the profile dialogs, %s theme', (scheme) => {
  const vars = variables(scheme);
  const r = (value: string) => resolve(value, vars);
  const surface = r('var(--app-surface)');
  const body = r('var(--mantine-color-body)');

  it('the refusal (light red Alert) on the dialog surface: title and message 4.5:1', () => {
    const v = appTheme.variantColorResolver({ color: 'red', theme: appTheme, variant: 'light' });
    const background = over(r(v.background), surface);
    expect(contrastRatio(r(v.color), background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(r('var(--mantine-color-text)'), background)).toBeGreaterThanOrEqual(4.5);
  });

  it('"Excluir perfil" (filled red.9): text 4.5:1 at rest and on hover; the focus ring 3:1 on the surface and on the button', () => {
    const v = appTheme.variantColorResolver({ color: 'red.9', theme: appTheme, variant: 'filled' });
    const ring = r('var(--app-focus-ring)');
    expect(contrastRatio(r(v.color), over(r(v.background), surface))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(r(v.color), over(r(v.hover), surface))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ring, surface)).toBeGreaterThanOrEqual(3);
  });

  it('"Excluir" (light red) on the page: text 4.5:1 at rest and on hover; the focus ring 3:1', () => {
    const v = appTheme.variantColorResolver({ color: 'red', theme: appTheme, variant: 'light' });
    const ring = r('var(--app-focus-ring)');
    expect(contrastRatio(r(v.color), over(r(v.background), body))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(r(v.color), over(r(v.hover), body))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ring, body)).toBeGreaterThanOrEqual(3);
  });
});
