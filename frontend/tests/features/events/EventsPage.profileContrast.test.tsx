/**
 * The requirement profile of an event with exams (§ 6.5, § 6.7; #144, step 4d-2b), read only in
 * "Editar evento", in both themes (skill `tomiyama-design`): the disabled select keeps its value
 * readable (4.5:1, `READ_ONLY_SELECT_STYLES`), its arrow in the control border (3:1), and the
 * reason under it is readable text (4.5:1) on the dialog. And the field enabled, on "Novo evento":
 * the arrow in the control border.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { COLOR_SCHEME_KEY } from '../../../src/app/theme';
import { PROFILE_LOCKED_REASON } from '../../../src/features/events/eventFormModel';
import { createMockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { Styles, expectContrast, hex, loadStyles } from '../../computedCss';
import { server, TEST_API_URL } from '../../msw-server';
import { openEdit, openEvents, openNew } from './helpers';

type Scheme = 'light' | 'dark';

const MIN_TEXT = 4.5;
const MIN_INDICATOR = 3;
const CONTROL_BORDER: Record<Scheme, string> = { light: '#737b83', dark: '#8f8f8f' };

function profileSelect(dialog: HTMLElement): HTMLSelectElement {
  return within(dialog).getByRole<HTMLSelectElement>('combobox', {
    name: /^Perfil de requisitos/,
  });
}

function chevronOf(select: HTMLElement) {
  const chevron = select
    .closest('.mantine-Input-wrapper')
    ?.querySelector('.mantine-ComboboxChevron-chevron');
  if (!chevron) throw new Error('O seletor deveria ter a seta.');
  return chevron;
}

async function expectChevron(select: HTMLElement, scheme: Scheme, where: string) {
  const styles = await Styles.now();
  const color = styles.textColor(chevronOf(select));
  expect(hex(color), `seta de ${where}`).toBe(CONTROL_BORDER[scheme]);
  expectContrast(`seta de ${where}`, color, styles.background(select), MIN_INDICATOR);
}

beforeAll(loadStyles);

describe.each<Scheme>(['light', 'dark'])('event profile in the %s theme (§ 6.7)', (scheme) => {
  beforeEach(() => {
    window.localStorage.setItem(COLOR_SCHEME_KEY, scheme);
    const db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('read only: the value, the arrow and the reason are readable', async () => {
    const { user } = await openEvents();
    expect(document.documentElement).toHaveAttribute('data-mantine-color-scheme', scheme);
    const dialog = await openEdit(user, 'Exame março/2026');
    const select = profileSelect(dialog);
    await waitFor(() => {
      expect(select).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    });
    expect(select).toBeDisabled();

    await expectChevron(select, scheme, 'perfil somente leitura');
    const styles = await Styles.now();
    expectContrast(
      'valor do perfil somente leitura',
      styles.textColor(select),
      styles.background(select),
      MIN_TEXT,
    );
    const reason = within(dialog).getByText(PROFILE_LOCKED_REASON);
    expectContrast(
      'motivo do perfil somente leitura',
      styles.textColor(reason),
      styles.background(reason),
      MIN_TEXT,
    );
  });

  it('enabled on "Novo evento": the arrow in the control border', async () => {
    const { user } = await openEvents();
    const dialog = await openNew(user);
    const select = profileSelect(dialog);
    expect(select).toBeEnabled();
    await expectChevron(select, scheme, 'perfil do novo evento');
    expect(screen.getByRole('dialog', { name: 'Novo evento' })).toBe(dialog);
  });
});
