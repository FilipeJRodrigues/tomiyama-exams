/**
 * Exam day (§ 6.3) with `exam_in_progress` of `GET /students` (#198), beyond the regression
 * tests of the card: the exam in progress in this event that the exams list does not bring yet,
 * the race of a confirmation refused because the student is held in another event (the list
 * reloads and the focus follows to the new "Abrir exame"), a blocked student held elsewhere and
 * the look of the line (§ 6.7: text, icon and the error color, as the blocked state).
 */
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { examPath } from '../../../src/app/navigation';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';

const OPEN = MOCK_EVENT_IDS.open;
const CLOSED = MOCK_EVENT_IDS.closed;
const BRUNO = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e02';
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';
const OPEN_EXAMS_URL = `${TEST_API_URL}/events/${OPEN}/exams`;
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';
const CARLA_LINE = 'Exame em andamento em Exame março/2026 (01/03/2026)';
const CARLA_LINK = 'Abrir exame de Carla Mendes no evento Exame março/2026';

let db: MockDb;

/** The student gets an exam in progress in `eventId` (a copy of Helena's). */
function holdInProgress(studentId: string, eventId: string) {
  const template = db.exams.find((exam) => exam.status === 'IN_PROGRESS')!;
  db.exams.push({
    ...template,
    id: `exame-${studentId}-${eventId}`,
    event_id: eventId,
    student_id: studentId,
  });
}

function rowOf(name: string): HTMLElement {
  const table = screen.getByRole('table', { name: LIST });
  return within(table).getByRole('rowheader', { name }).closest('tr')!;
}

function filterRadio(name: RegExp) {
  return within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' })).getByRole('radio', {
    name,
  });
}

describe('exam day, exam in progress (§ 6.3, RN005, #198)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    db = createMockDb({ includeShowcase: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rn005 an exam in progress in this event that the exams list does not bring yet: present, "Abrir exame" of this event', async () => {
    // The eventually consistent read of the exams comes without Helena's exam.
    server.use(http.get(OPEN_EXAMS_URL, () => HttpResponse.json([])));
    await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });

    const row = rowOf('Helena Prado');
    expect(row).toHaveTextContent('Presente · Em andamento');
    expect(row).not.toHaveTextContent('Exame em andamento em');
    expect(within(row).getByRole('link', { name: 'Abrir exame de Helena Prado' })).toHaveAttribute(
      'href',
      examPath(OPEN, HELENA),
    );
    expect(within(row).queryByRole('button')).toBeNull();
    expect(filterRadio(/^Presentes \(1\)$/)).toBeInTheDocument();
    expect(filterRadio(/^Elegíveis \(3\)$/)).toBeInTheDocument();
  });

  it('rn005 a confirmation refused for an exam in progress elsewhere: the API message, the list reloads and the focus goes to the new "Abrir exame"', async () => {
    const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    // Another examiner confirmed Carla in the closed event before it closed; this list is older.
    holdInProgress(CARLA, CLOSED);
    const button = within(rowOf('Carla Mendes')).getByRole('button', {
      name: 'Confirmar presença de Carla Mendes',
    });
    await user.click(button);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível confirmar a presença de Carla Mendes');
    expect(alert).toHaveTextContent(
      'O aluno já tem um exame em andamento no evento Exame março/2026 (01/03/2026). Decida esse exame ou remova a presença primeiro.',
    );
    const link = await within(rowOf('Carla Mendes')).findByRole('link', { name: CARLA_LINK });
    expect(link).toHaveAttribute('href', examPath(CLOSED, CARLA));
    expect(within(rowOf('Carla Mendes')).getByText(CARLA_LINE)).toBeVisible();
    expect(within(rowOf('Carla Mendes')).queryByRole('button')).toBeNull();
    await waitFor(() => {
      expect(link).toHaveFocus();
    });
    expect(filterRadio(/^Bloqueados \(5\)$/)).toBeInTheDocument();
  });

  it('rn005 the focus the examiner moved away stays there when the refused row changes', async () => {
    const { user } = await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });
    holdInProgress(CARLA, CLOSED);
    await user.click(
      within(rowOf('Carla Mendes')).getByRole('button', {
        name: 'Confirmar presença de Carla Mendes',
      }),
    );
    const search = screen.getByRole('searchbox', { name: 'Buscar por nome' });
    await user.click(search);
    await within(rowOf('Carla Mendes')).findByRole('link', { name: CARLA_LINK });
    expect(search).toHaveFocus();
  });

  it('rn005 a blocked student held elsewhere keeps the reason, with the line and "Abrir exame" of the other event', async () => {
    holdInProgress(BRUNO, CLOSED);
    await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });

    const row = rowOf('Bruno Souza');
    expect(
      within(row).getByText('Bloqueado: Idade mínima para a faixa Azul/Amarela: 8 anos'),
    ).toBeVisible();
    expect(within(row).getByText(CARLA_LINE)).toBeVisible();
    expect(
      within(row).getByRole('link', {
        name: 'Abrir exame de Bruno Souza no evento Exame março/2026',
      }),
    ).toHaveAttribute('href', examPath(CLOSED, BRUNO));
  });

  it('writes the line as the blocked state: text, decorative icon and the error color; no "Elegível" beside it', async () => {
    holdInProgress(CARLA, CLOSED);
    await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    await screen.findByRole('table', { name: LIST });

    const line = within(rowOf('Carla Mendes')).getByText(CARLA_LINE, { selector: 'span' });
    expect(line.getAttribute('style')).toContain('var(--mantine-color-error)');
    // Long event names wrap instead of widening the column or the card (§ 6.7).
    expect(line.getAttribute('style')).toContain('overflow-wrap: anywhere');
    const status = line.closest('[data-status]');
    expect(status).toHaveAttribute('data-status', 'blocked');
    expect(status?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(within(rowOf('Carla Mendes')).queryByText('Elegível')).toBeNull();
  });

  it('rn005 at 320 px the card shows the line and only the link of the other event', async () => {
    setViewportWidth(320);
    holdInProgress(CARLA, CLOSED);
    await renderApp({ route: ROUTE, signedInAs: 'examiner' });
    const list = await screen.findByRole('list', { name: LIST });
    const card = within(list)
      .getAllByRole('listitem')
      .find((item) => within(item).queryByRole('heading', { name: 'Carla Mendes' }))!;

    expect(within(card).getByText(CARLA_LINE)).toBeVisible();
    expect(
      Array.from(card.querySelectorAll('button, a[href]')).map((control) =>
        control.getAttribute('aria-label'),
      ),
    ).toEqual([CARLA_LINK]);
  });
});
