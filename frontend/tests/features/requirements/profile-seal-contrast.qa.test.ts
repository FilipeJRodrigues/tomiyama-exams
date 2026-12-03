/**
 * qa-frontend da etapa 4a do #144: contraste (§ 6.7, 4,5:1 para texto) dos selos do seletor de
 * perfil (`ProfilePicker`: `Badge` `light` em `primary` para "Principal", `gray` para
 * "Copiando…" e "Excluindo…", `orange` para "Cópia parada" e "Exclusão parada") e do aviso
 * laranja "Perfil de requisitos não encontrado", nos dois temas, sobre a página (a tela não
 * põe o seletor num cartão). Resolve as variáveis com o tema do app, como o `MantineProvider`.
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
    const d = hex[1] ?? '';
    const full = d.length === 3 ? d.replace(/./g, (c) => c + c) : d;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)).concat(1) as [
      number,
      number,
      number,
      number,
    ];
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

describe.each<Scheme>(['light', 'dark'])(
  'selos e aviso do seletor de perfil no tema %s',
  (scheme) => {
    const vars = variables(scheme);
    const r = (value: string) => resolve(value, vars);
    const body = r('var(--mantine-color-body)');

    it.each([
      ['primary', 'Principal'],
      ['gray', 'Copiando… / Excluindo…'],
      ['orange', 'Cópia parada / Exclusão parada / aviso do perfil que sumiu'],
    ])('Badge light %s (%s): texto ≥ 4,5:1', (color) => {
      const v = appTheme.variantColorResolver({ color, theme: appTheme, variant: 'light' });
      const ratio = contrastRatio(r(v.color), over(r(v.background), body));
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });

    it('texto do cadeado (descrição do campo, dimmed) sobre a página', () => {
      expect(contrastRatio(r('var(--mantine-color-dimmed)'), body)).toBeGreaterThanOrEqual(4.5);
    });
  },
);
