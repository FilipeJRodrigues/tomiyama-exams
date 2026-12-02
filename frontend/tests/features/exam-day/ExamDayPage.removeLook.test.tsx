/**
 * The look of "Remover presença" (RN020, #199; skill `tomiyama-design`, "Botões": perigo), in both
 * schemes, measured with the rule that wins the cascade on each element (`tests/computedCss.ts`):
 *
 * - In the row, the button that only opens the confirmation: `light` red, text 4.5:1 or more on
 *   its own background, at rest and on hover (the table row is hovered with it), in the table and
 *   in the phone card; the focus ring 3:1 or more on what is around it.
 * - In the dialog, the button that confirms: the red of the logo, filled, white text and icon at
 *   4.5:1 or more at rest and on hover; a border of 2 px, light in the dark scheme (the red is
 *   2.80:1 on the dialog there), the fill itself in the light one, 3:1 or more on the dialog.
 * - No hex in the code of the screen.
 */
import { act, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BRAND_COLORS, COLOR_SCHEME_KEY } from '../../../src/app/theme';
import { createMockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { Styles, expectContrast, hex, loadStyles, type Rgb } from '../../computedCss';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';

type Scheme = 'light' | 'dark';

const SCHEMES: readonly Scheme[] = ['light', 'dark'];
const MIN_TEXT = 4.5;
const MIN_INDICATOR = 3;
const ROW_BUTTON = 'Remover presença de Helena Prado';
const WHITE = '#ffffff';
/** Dialogs and cards. */
const SURFACE: Record<Scheme, string> = { light: WHITE, dark: '#2a2a2a' };
/** The light border of the filled buttons in the dark scheme: the main text color, dark.0. */
const LIGHT_BORDER = '#c9c9c9';
const RED_HOVER = '#a91709';
const RING: Record<Scheme, string> = {
  light: BRAND_COLORS.blue.toLowerCase(),
  dark: BRAND_COLORS.yellow.toLowerCase(),
};

/** `2px`, `0.125rem` or Mantine's `calc(0.125rem * 1)`, in px. */
function toPx(value: string): number {
  const text = value.replace(/\s+/g, ' ').trim();
  const px = /^(-?[\d.]+)px$/.exec(text);
  if (px) return Number(px[1]);
  const rem = /^(-?[\d.]+)rem$/.exec(text);
  if (rem) return Number(rem[1]) * 16;
  const scaled = /^calc\((-?[\d.]+)rem \* ([\d.]+)\)$/.exec(text);
  if (scaled) return Number(scaled[1]) * 16 * Number(scaled[2]);
  throw new Error(`Medida não reconhecida: "${value}"`);
}

function borderWidthPx(styles: Styles, target: Element): number {
  const winner = styles.declared(target, ['border', 'border-width']);
  if (winner === null) throw new Error('O botão não tem borda nas folhas de estilo.');
  const value = styles.resolve(target, winner.value);
  const width = winner.prop === 'border' ? value.split(/\s+(?![^(]*\))/)[0] : value;
  return toPx(width ?? '');
}

function borderValue(styles: Styles, target: Element): string {
  const winner = styles.declared(target, ['border', 'border-color']);
  if (winner === null) throw new Error('O botão não tem borda nas folhas de estilo.');
  return styles.resolve(target, winner.value);
}

/** What is painted around the element: the row, the card or the dialog. */
function around(styles: Styles, target: HTMLElement): Rgb {
  return styles.background(target.parentElement ?? target);
}

async function openExamDay(scheme: Scheme, width = 1280) {
  window.localStorage.setItem(COLOR_SCHEME_KEY, scheme);
  setViewportWidth(width);
  const rendered = await renderApp({ route: '/dia-do-exame', signedInAs: 'examiner' });
  await screen.findByRole('button', { name: ROW_BUTTON });
  expect(document.documentElement).toHaveAttribute('data-mantine-color-scheme', scheme);
  return rendered;
}

/** The row button: text on its own background at rest and on hover, and the focus ring. */
async function expectRowButton(scheme: Scheme, where: string) {
  const target = screen.getByRole('button', { name: ROW_BUTTON });
  expect(target).toHaveAttribute('data-variant', 'light');
  for (const hovered of [false, true]) {
    const styles = await Styles.now(hovered ? { hover: target } : {});
    const label = `"Remover presença" (${where})${hovered ? ' em hover' : ''}, tema ${scheme}`;
    const background = styles.background(target);
    expectContrast(`texto de ${label}`, styles.textColor(target), background, MIN_TEXT);
    const icon = target.querySelector('svg');
    if (!icon) throw new Error('O botão não tem ícone.');
    expectContrast(`ícone de ${label}`, styles.textColor(icon), background, MIN_INDICATOR);
  }
  act(() => {
    target.focus();
  });
  const styles = await Styles.now();
  const ring = styles.focusRingColor(target);
  expect(hex(ring)).toBe(RING[scheme]);
  expectContrast(
    `anel de foco de "Remover presença" (${where}), tema ${scheme}`,
    ring,
    around(styles, target),
    MIN_INDICATOR,
  );
}

beforeAll(loadStyles);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
  server.use(
    ...createHandlers({ baseUrl: TEST_API_URL, db: createMockDb({ includeShowcase: true }) }),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each<Scheme>(SCHEMES)('"Remover presença" no tema %s (RN020, #199)', (scheme) => {
  it('rn020 na linha da tabela: perigo secundário (light vermelho), legível em repouso e em hover', async () => {
    await openExamDay(scheme);
    await expectRowButton(scheme, 'tabela');
  });

  it('rn020 no cartão do celular (390 px): o mesmo', async () => {
    await openExamDay(scheme, 390);
    await expectRowButton(scheme, 'cartão');
  });

  it('rn020 na janela: vermelho do logo cheio, texto e ícone brancos, borda de 2 px', async () => {
    const { user } = await openExamDay(scheme);
    await user.click(screen.getByRole('button', { name: ROW_BUTTON }));
    const dialog = await screen.findByRole('dialog', { name: 'Remover presença' });
    const target = await within(dialog).findByRole('button', { name: 'Remover presença' });
    expect(target).toHaveAttribute('data-variant', 'filled');
    for (const hovered of [false, true]) {
      const styles = await Styles.now(hovered ? { hover: target } : {});
      const label = `"Remover presença" da janela${hovered ? ' em hover' : ''}, tema ${scheme}`;
      const fill = styles.background(target);
      const text = styles.textColor(target);
      const surface = around(styles, target);
      expect(hex(fill), label).toBe(hovered ? RED_HOVER : BRAND_COLORS.red.toLowerCase());
      expect(hex(text), label).toBe(WHITE);
      expect(hex(styles.textColor(target.querySelector('svg')!)), label).toBe(WHITE);
      expectContrast(`texto de ${label}`, text, fill, MIN_TEXT);
      expect(hex(surface), label).toBe(SURFACE[scheme]);
      expect(borderWidthPx(styles, target), label).toBe(2);
      if (scheme === 'dark') {
        expect(hex(styles.borderColor(target)), label).toBe(LIGHT_BORDER);
        expectContrast(
          `borda de ${label} contra a janela`,
          styles.borderColor(target),
          surface,
          MIN_INDICATOR,
        );
      } else {
        // Transparent: the fill shows in the border box, and it stands out from the white dialog.
        expect(borderValue(styles, target), label).toMatch(/\btransparent\b/);
        expectContrast(`borda de ${label} contra a janela`, fill, surface, MIN_INDICATOR);
      }
    }
  });
});

const sources = import.meta.glob<string>(
  [
    '../../../src/features/exam-day/ExamDayPage.tsx',
    '../../../src/features/exam-day/RemoveAttendanceDialog.tsx',
  ],
  { query: '?raw', import: 'default', eager: true },
);

it('nenhum hex fixo nos arquivos da remoção de presença', () => {
  expect(Object.keys(sources)).toHaveLength(2);
  for (const [file, code] of Object.entries(sources)) {
    // Without the comments: they cite issues (#198), not colors.
    const text = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(text.match(/#[0-9a-f]{3,8}\b/gi), file).toBeNull();
  }
});
