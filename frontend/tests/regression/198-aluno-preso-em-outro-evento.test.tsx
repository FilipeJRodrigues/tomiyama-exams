/**
 * Erro (relatado pelo responsável em 2026-11-30): no Dia do exame (§ 6.3) de um evento aberto, um
 * aluno aparecia como "Elegível", com o botão "Confirmar presença". Ao clicar, vinha o 409 "O aluno
 * já tem um exame em andamento em outro evento.". O exame que o prendia (RN005) era de um evento
 * encerrado (RN008a, encerrado antes da trava do encerramento). A tela não avisava antes: ela não
 * lê o campo `exam_in_progress` que `GET /students` traz desde a etapa 1 (PR #201,
 * `backend/README.md`, "Exame em andamento na lista").
 * Esperado (decisão do responsável e do master), para o aluno cujo `exam_in_progress.event_id` é
 * de outro evento que não o da tela:
 * 1. na situação, além da elegibilidade, a linha "Exame em andamento em {event_name} ({dd/mm/aaaa})";
 * 2. nunca "Confirmar presença"; no lugar, o link "Abrir exame" (com aparência de botão) para
 *    `examPath(exam_in_progress.event_id, aluno)`, com o nome acessível "Abrir exame de {aluno} no
 *    evento {event_name}", com o evento da tela aberto ou encerrado;
 * 3. com `event_id` null (evento não achado): "Exame em andamento em outro evento", sem link e sem
 *    "Confirmar presença";
 * 4. o aluno conta em "Bloqueados", e não em "Elegíveis", e os contadores acompanham;
 * 5. o mesmo nos cartões do celular (§ 6.7).
 * Não mudam (passam hoje e não podem quebrar com a correção): o aluno com exame em andamento no
 * próprio evento da tela (presente, "Abrir exame" do evento da tela) e o aluno sem exame em
 * andamento.
 * Issue: #198
 */
import { screen, waitFor, within } from '@testing-library/react';
import { getResponse, http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StudentView } from '../../src/api/types';
import { examPath } from '../../src/app/navigation';
import { MOCK_EVENT_IDS, createMockDb, type MockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { server, TEST_API_URL } from '../msw-server';
import { renderApp } from '../render';
import { setViewportWidth } from '../viewport';

/** "Exame novembro/2026", 21/11/2026, open; Helena's exam is in progress there. */
const OPEN = MOCK_EVENT_IDS.open;
/** "Exame março/2026", 01/03/2026, closed. */
const CLOSED = MOCK_EVENT_IDS.closed;
/** An event the API no longer finds (deleted by hand): `exam_in_progress.event_id` comes null. */
const GONE_EVENT = '5e1b7c2a-3d4f-4a6b-8c9d-0e1f2a3b4cff';

const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';
const BRUNO = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e02';
const CARLA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e03';
const HELENA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e08';

const STUDENTS_URL = `${TEST_API_URL}/students`;
const OPEN_EXAMS_URL = `${TEST_API_URL}/events/${OPEN}/exams`;
const ROUTE = '/dia-do-exame';
const LIST = 'Alunos do evento';

const CARLA_LINE = 'Exame em andamento em Exame março/2026 (01/03/2026)';
const CARLA_LINK = 'Abrir exame de Carla Mendes no evento Exame março/2026';
const HELENA_LINE = 'Exame em andamento em Exame novembro/2026 (21/11/2026)';
const HELENA_LINK = 'Abrir exame de Helena Prado no evento Exame novembro/2026';
const UNKNOWN_LINE = 'Exame em andamento em outro evento';
/** Start of every line of this kind: none may show for a student who is not held elsewhere. */
const ANY_LINE = /^Exame em andamento em /;

/** `exam_in_progress` of `GET /students` (backend/README.md, "Exame em andamento na lista"). */
interface ExamInProgress {
  exam_id: string;
  event_id: string | null;
  event_name: string | null;
  event_date: string | null;
}

/** `StudentView` plus the field of #198, which the frontend type may not have yet. */
type StudentWithExamInProgress = StudentView & { exam_in_progress: ExamInProgress | null };

let db: MockDb;
/** The last list of students the simulated API sent. */
let served: StudentWithExamInProgress[] = [];

/** Like the backend: the student's exam in progress (one at most, RN005) and its event. */
function examInProgressOf(studentId: string): ExamInProgress | null {
  const exam = db.exams.find(
    (item) => item.student_id === studentId && item.status === 'IN_PROGRESS',
  );
  if (!exam) return null;
  const event = db.events.find((item) => item.id === exam.event_id);
  if (!event) return { exam_id: exam.id, event_id: null, event_name: null, event_date: null };
  return {
    exam_id: exam.id,
    event_id: event.id,
    event_name: event.name,
    event_date: event.exam_date,
  };
}

/**
 * The simulated API of the showcase data, with `exam_in_progress` in each student of
 * `GET /students`, computed from the exams as the backend does since #198.
 */
function installApi() {
  db = createMockDb({ includeShowcase: true });
  const handlers = createHandlers({ baseUrl: TEST_API_URL, db });
  server.use(...handlers);
  server.use(
    http.get(STUDENTS_URL, async ({ request }) => {
      const answer = await getResponse(handlers, request.clone());
      if (!answer) return undefined;
      if (!answer.ok) {
        return HttpResponse.json((await answer.json()) as Record<string, unknown>, {
          status: answer.status,
        });
      }
      const students = (await answer.json()) as StudentView[];
      served = students.map((student) => ({
        ...student,
        exam_in_progress: examInProgressOf(student.id),
      }));
      return HttpResponse.json(served);
    }),
  );
}

/** The student gets an exam in progress in `eventId` (a copy of Helena's, the only one). */
function holdInProgress(studentId: string, eventId: string) {
  const template = db.exams.find((exam) => exam.status === 'IN_PROGRESS');
  if (!template) throw new Error('sem exame em andamento nos dados de vitrine');
  db.exams.push({
    ...template,
    id: `6f2c8d1e-4b3a-4c5d-9e6f-${eventId.slice(-2)}${studentId.slice(-10)}`,
    event_id: eventId,
    student_id: studentId,
  });
}

async function openExamDay(route = ROUTE) {
  const rendered = await renderApp({ route, signedInAs: 'examiner' });
  await screen.findByRole('table', { name: LIST });
  return rendered;
}

function rowOf(name: string): HTMLElement {
  const table = screen.getByRole('table', { name: LIST });
  return within(table).getByRole('rowheader', { name }).closest('tr')!;
}

/** Columns: Aluno, Idade, Faixa atual, Próximo exame, Situação, Ação. */
function situationCell(row: HTMLElement): HTMLElement {
  return row.querySelectorAll<HTMLElement>('th, td')[4]!;
}

function actionCell(row: HTMLElement): HTMLElement {
  return row.querySelectorAll<HTMLElement>('th, td')[5]!;
}

function filterRadio(name: RegExp) {
  return within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' })).getByRole('radio', {
    name,
  });
}

/** The label of each filter, with its count: `Todos (7)`. */
function filterLabels(): string[] {
  return within(screen.getByRole('radiogroup', { name: 'Filtrar alunos' }))
    .getAllByRole<HTMLInputElement>('radio')
    .map((radio) => radio.labels?.[0]?.textContent.trim() ?? '');
}

/** Names of the rows on screen, in order. */
function shownNames(): string[] {
  return within(screen.getByRole('table', { name: LIST }))
    .getAllByRole('rowheader')
    .map((cell) => cell.textContent);
}

/** Text of each button and link of an element (what the examiner can press there). */
function controls(element: HTMLElement): string[] {
  return Array.from(element.querySelectorAll('button, a[href]')).map((control) =>
    control.textContent.trim(),
  );
}

describe('Dia do exame: aluno preso num exame em andamento de outro evento (§ 6.3, RN005, RN008a, #198)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 2, 12) });
    installApi();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('contrato: o GET /students simulado traz exam_in_progress como o backend (base dos outros casos)', async () => {
    holdInProgress(CARLA, CLOSED);
    holdInProgress(ANA, GONE_EVENT);
    await openExamDay();

    const of = (id: string) => served.find((student) => student.id === id)?.exam_in_progress;
    expect(of(CARLA)).toMatchObject({
      event_id: CLOSED,
      event_name: 'Exame março/2026',
      event_date: '2026-03-01',
    });
    expect(of(HELENA)).toMatchObject({
      event_id: OPEN,
      event_name: 'Exame novembro/2026',
      event_date: '2026-11-21',
    });
    expect(of(ANA)).toMatchObject({ event_id: null, event_name: null, event_date: null });
    expect(of(ANA)?.exam_id).toEqual(expect.any(String));
    expect(of(BRUNO)).toBeNull();
  });

  describe('caso relatado: preso num evento encerrado, na tela do evento aberto', () => {
    beforeEach(() => {
      holdInProgress(CARLA, CLOSED);
    });

    it('a situação mostra "Exame em andamento em Exame março/2026 (01/03/2026)"', async () => {
      await openExamDay();
      expect(within(situationCell(rowOf('Carla Mendes'))).getByText(CARLA_LINE)).toBeVisible();
    });

    it('rn005 nunca "Confirmar presença" para o aluno preso em outro evento', async () => {
      await openExamDay();
      expect(
        screen.queryByRole('button', { name: 'Confirmar presença de Carla Mendes' }),
        'o botão "Confirmar presença" leva ao 409 do RN005',
      ).not.toBeInTheDocument();
      expect(within(rowOf('Carla Mendes')).queryAllByRole('button')).toHaveLength(0);
    });

    it('"Abrir exame" leva ao exame do outro evento, com o evento no nome acessível', async () => {
      const { user, router } = await openExamDay();
      const action = actionCell(rowOf('Carla Mendes'));
      const link = within(action).getByRole('link', { name: CARLA_LINK });
      expect(link).toHaveTextContent(/^Abrir exame$/);
      expect(link).toHaveAttribute('href', examPath(CLOSED, CARLA));
      expect(controls(action)).toEqual(['Abrir exame']);

      await user.click(link);
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(examPath(CLOSED, CARLA));
      });
    });

    it('filtros: o aluno conta em "Bloqueados" e não em "Elegíveis"; os contadores acompanham a busca', async () => {
      const { user } = await openExamDay();

      expect(filterLabels()).toEqual([
        'Todos (7)',
        'Elegíveis (2)',
        'Bloqueados (5)',
        'Presentes (1)',
      ]);
      expect(filterRadio(/^Todos/)).toBeChecked();

      await user.click(filterRadio(/^Elegíveis/));
      expect(shownNames()).toEqual(['Ana Souza', 'Helena Prado']);
      await user.click(filterRadio(/^Bloqueados/));
      expect(shownNames()).toEqual([
        'Bruno Souza',
        'Carla Mendes',
        'Davi Oliveira',
        'Fábio Lima',
        'Gabriel Costa',
      ]);
      await user.click(filterRadio(/^Presentes/));
      expect(shownNames()).toEqual(['Helena Prado']);

      await user.click(filterRadio(/^Todos/));
      await user.type(screen.getByRole('searchbox', { name: 'Buscar por nome' }), 'carla');
      expect(filterLabels()).toEqual([
        'Todos (1)',
        'Elegíveis (0)',
        'Bloqueados (1)',
        'Presentes (0)',
      ]);
    });

    it.each([390, 640])(
      'celular (%i px, § 6.7): o cartão mostra a linha e só o link "Abrir exame" do outro evento',
      async (width) => {
        setViewportWidth(width);
        await renderApp({ route: ROUTE, signedInAs: 'examiner' });
        const list = await screen.findByRole('list', { name: LIST });
        const card = within(list)
          .getAllByRole('listitem')
          .find((item) => within(item).queryByRole('heading', { name: 'Carla Mendes' }))!;

        const situation = Array.from(card.querySelectorAll('dt')).find(
          (dt) => dt.textContent === 'Situação',
        )!.nextElementSibling as HTMLElement;
        expect(within(situation).getByText(CARLA_LINE)).toBeVisible();
        expect(controls(card)).toEqual(['Abrir exame']);
        expect(within(card).getByRole('link', { name: CARLA_LINK })).toHaveAttribute(
          'href',
          examPath(CLOSED, CARLA),
        );
      },
    );
  });

  describe('tela de um evento encerrado: aluno preso no evento aberto', () => {
    it('o link "Abrir exame" do outro evento aparece também com o evento da tela encerrado', async () => {
      await openExamDay(`${ROUTE}?evento=${CLOSED}`);
      const row = rowOf('Helena Prado');

      expect(within(situationCell(row)).getByText(HELENA_LINE)).toBeVisible();
      const link = within(actionCell(row)).getByRole('link', { name: HELENA_LINK });
      expect(link).toHaveTextContent(/^Abrir exame$/);
      expect(link).toHaveAttribute('href', examPath(OPEN, HELENA));
      expect(within(row).queryAllByRole('button')).toHaveLength(0);
    });
  });

  describe('evento do exame não achado (event_id null)', () => {
    beforeEach(() => {
      holdInProgress(ANA, GONE_EVENT);
    });

    it('a situação mostra "Exame em andamento em outro evento"', async () => {
      await openExamDay();
      expect(within(situationCell(rowOf('Ana Souza'))).getByText(UNKNOWN_LINE)).toBeVisible();
    });

    it('rn005 sem "Confirmar presença" e sem link', async () => {
      await openExamDay();
      const row = rowOf('Ana Souza');
      expect(
        screen.queryByRole('button', { name: 'Confirmar presença de Ana Souza' }),
        'o botão "Confirmar presença" leva ao 409 do RN005',
      ).not.toBeInTheDocument();
      expect(controls(row)).toEqual([]);
    });

    it('filtros: o aluno conta em "Bloqueados" e não em "Elegíveis"', async () => {
      const { user } = await openExamDay();
      expect(filterLabels()).toEqual([
        'Todos (7)',
        'Elegíveis (2)',
        'Bloqueados (5)',
        'Presentes (1)',
      ]);
      await user.click(filterRadio(/^Bloqueados/));
      expect(shownNames()).toContain('Ana Souza');
      await user.click(filterRadio(/^Elegíveis/));
      expect(shownNames()).toEqual(['Carla Mendes', 'Helena Prado']);
    });
  });

  describe('guarda: o que não muda (passa hoje)', () => {
    beforeEach(() => {
      holdInProgress(CARLA, CLOSED);
    });

    it('rn005 aluno com exame em andamento no próprio evento da tela: presente, com "Abrir exame" deste evento', async () => {
      await openExamDay();
      const row = rowOf('Helena Prado');

      expect(within(situationCell(row)).getByText('Presente · Em andamento')).toBeVisible();
      expect(within(row).queryByText(ANY_LINE)).not.toBeInTheDocument();
      const action = actionCell(row);
      const link = within(action).getByRole('link', {
        name: 'Abrir exame de Helena Prado',
      });
      expect(link).toHaveAttribute('href', examPath(OPEN, HELENA));
      // RN020 (#199, decisão do responsável de 2026-11-30): o exame em andamento deste evento, com
      // o evento aberto, ganha "Remover presença" ao lado de "Abrir exame". A lista continua exata:
      // um só link, o deste evento (nunca o "… no evento …" do aluno preso em outro), e nunca
      // "Confirmar presença".
      expect(controls(action)).toEqual(['Abrir exame', 'Remover presença']);
      expect(within(action).getAllByRole('link')).toEqual([link]);
      expect(
        within(action).getByRole('button', { name: 'Remover presença de Helena Prado' }),
      ).toBeEnabled();
      expect(
        screen.queryByRole('button', { name: 'Confirmar presença de Helena Prado' }),
        'o aluno presente neste evento nunca tem "Confirmar presença" (RN005)',
      ).not.toBeInTheDocument();
    });

    it('rn005 aluno sem exame em andamento: "Confirmar presença", sem a linha', async () => {
      await openExamDay();
      const row = rowOf('Ana Souza');

      expect(within(row).queryByText(ANY_LINE)).not.toBeInTheDocument();
      expect(
        within(actionCell(row)).getByRole('button', { name: 'Confirmar presença de Ana Souza' }),
      ).toBeEnabled();
      expect(within(row).queryByRole('link')).not.toBeInTheDocument();
    });

    it('rn005 corrida: a recusa 409 que nomeia o evento aparece no aviso da presença', async () => {
      const message =
        'O aluno já tem um exame em andamento no evento Exame março/2026 (01/03/2026). Decida esse exame ou remova a presença primeiro.';
      server.use(
        http.post(OPEN_EXAMS_URL, () => HttpResponse.json({ message }, { status: 409 }), {
          once: true,
        }),
      );
      const { user } = await openExamDay();
      await user.click(
        within(rowOf('Ana Souza')).getByRole('button', { name: 'Confirmar presença de Ana Souza' }),
      );

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Não foi possível confirmar a presença de Ana Souza');
      expect(alert).toHaveTextContent(message);
    });
  });
});
