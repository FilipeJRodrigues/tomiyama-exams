/**
 * Cobertura do qa-frontend na etapa 4d-2 do #144 (§ 6.5, § 6.7, RN016): o perfil de requisitos em
 * "Novo evento" e "Editar evento", além dos testes da etapa. A ordem do Tab (com o campo só
 * leitura e com a falha dos perfis); dois examinadores (perfil renomeado, excluído, troca de
 * perfil e presença com a janela aberta); `has_exams` depois da presença e da remoção no Dia do
 * exame e depois de encerrar removendo as presenças (#211); a ficha pela tela no perfil do evento;
 * o contraste do campo com recusa e só leitura nos dois temas; a lista atrasada depois da troca de
 * perfil desta sessão (#212); a lista de Eventos sem coluna de perfil.
 */
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApiClient } from '../../../src/api/client';
import {
  MSG_EVENT_PROFILE_LOCKED,
  MSG_PROFILE_NOT_FOUND,
  confirmAttendance,
} from '../../../src/api/queries';
import { examPath } from '../../../src/app/navigation';
import { COLOR_SCHEME_KEY } from '../../../src/app/theme';
import { createMockAuth } from '../../../src/auth/mockAuth';
import { PROFILE_LOCKED_REASON } from '../../../src/features/events/eventFormModel';
import {
  MOCK_EVENT_IDS,
  MOCK_PROFILE_IDS,
  createMockDb,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { Styles, expectContrast, loadStyles } from '../../computedCss';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import {
  CLOSING_FAKE_CLOCK,
  HELENA,
  OPEN_NAME,
  examIdOf,
  secondStepWithList,
} from './closingHelpers';
import {
  EVENTS_URL,
  dialogGone,
  field,
  openEdit,
  openEvents,
  openNew,
  recordRequests,
  replaceText,
  writes,
} from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SENSEI = MOCK_PROFILE_IDS.ready;
const CHILDREN = MOCK_EVENT_IDS.openProfile;
const CHILDREN_NAME = 'Exame infantil/2026';
const CLOSED_NAME = 'Exame março/2026';
const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';

let db: MockDb;

function profileSelect(dialog: HTMLElement): HTMLSelectElement {
  return within(dialog).getByRole<HTMLSelectElement>('combobox', {
    name: /^Perfil de requisitos/,
  });
}

function optionLabels(select: HTMLSelectElement): string[] {
  return Array.from(select.options).map((option) => option.textContent);
}

async function profilesLoaded(dialog: HTMLElement, labels: readonly string[]) {
  await waitFor(() => {
    expect(optionLabels(profileSelect(dialog))).toEqual(labels);
  });
}

function saveButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

function addExam(eventId: string) {
  const [first] = db.exams;
  if (!first) throw new Error('sem exame no simulador');
  db.exams.push({ ...first, id: `exame-${eventId}`, event_id: eventId, status: 'IN_PROGRESS' });
}

async function fillNew(user: UserEvent, dialog: HTMLElement, name: string) {
  await replaceText(user, field(dialog, /^Nome/), name);
  await user.type(field(dialog, /^Data do exame/), '2026-12-05');
}

/** The element with the focus after each Tab, from the current one, as an accessible label. */
async function tabSequence(user: UserEvent, steps: number): Promise<string[]> {
  const seen: string[] = [];
  for (let index = 0; index < steps; index += 1) {
    await user.tab();
    const active = document.activeElement as HTMLElement | null;
    const label =
      active?.getAttribute('aria-label') ??
      (active?.id ? document.querySelector(`label[for="${active.id}"]`)?.textContent : null) ??
      active?.textContent ??
      '';
    seen.push(label.replace(/\s+/g, ' ').trim());
  }
  return seen;
}

describe('qa: perfil do evento, teclado (§ 6.7)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('Novo evento: Nome, Data, Situação, Perfil de requisitos, Cancelar, Salvar', async () => {
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    await waitFor(() => {
      expect(field(dialog, /^Nome/)).toHaveFocus();
    });
    const order = await tabSequence(user, 5);
    expect(order.map((label) => label.replace(/\s*\*$/, ''))).toEqual([
      'Data do exame',
      'Situação',
      'Perfil de requisitos',
      'Cancelar',
      'Salvar',
    ]);
  });

  it('Editar evento com exames: o perfil só leitura sai da ordem do Tab, e nada se perde', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);
    await waitFor(() => {
      expect(profileSelect(dialog)).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    });
    await waitFor(() => {
      expect(field(dialog, /^Nome/)).toHaveFocus();
    });
    const order = await tabSequence(user, 4);
    expect(order.map((label) => label.replace(/\s*\*$/, ''))).toEqual([
      'Data do exame',
      'Situação',
      'Cancelar',
      'Salvar',
    ]);
  });

  it('perfis com falha: "Tentar de novo" logo depois do campo, antes de "Cancelar"', async () => {
    server.use(
      http.get(PROFILES_URL, () =>
        HttpResponse.json({ message: 'Sistema ocupado no momento.' }, { status: 503 }),
      ),
    );
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await within(dialog).findByRole('button', { name: 'Tentar de novo' });
    await waitFor(() => {
      expect(field(dialog, /^Nome/)).toHaveFocus();
    });
    const order = await tabSequence(user, 6);
    expect(order.map((label) => label.replace(/\s*\*$/, ''))).toEqual([
      'Data do exame',
      'Situação',
      'Perfil de requisitos',
      'Tentar de novo',
      'Cancelar',
      'Salvar',
    ]);
    // Enter no nome envia o formulário por "Salvar", não por "Tentar de novo".
    const requests = recordRequests();
    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.type(field(dialog, /^Nome/), '{Enter}');
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: 'Exame dezembro/2026', exam_date: '2026-12-05', status: 'OPEN' },
    ]);
  });

  it('perfis com falha no evento com exames: "Tentar de novo" carrega os perfis e o foco vai para "Salvar" (o campo só leitura não o recebe)', async () => {
    server.use(
      http.get(
        PROFILES_URL,
        () => HttpResponse.json({ message: 'Sistema ocupado no momento.' }, { status: 503 }),
        { once: true },
      ),
    );
    const { user } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);
    const retry = await within(dialog).findByRole('button', { name: 'Tentar de novo' });
    expect(profileSelect(dialog)).toBeDisabled();
    expect(profileSelect(dialog)).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    await user.click(retry);
    await waitFor(() => {
      expect(profileSelect(dialog)).toHaveDisplayValue('Principal');
    });
    expect(
      within(dialog).queryByRole('button', { name: 'Tentar de novo' }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(saveButton(dialog)).toHaveFocus();
    });
  });
});

describe('qa: perfil do evento com dois examinadores (§ 6.5, RN016)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
  });

  it('perfil renomeado com a janela aberta: o rótulo acompanha a lista relida; o PUT não leva o perfil', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    db.requirementProfiles = db.requirementProfiles.map((profile) =>
      profile.id === SENSEI ? { ...profile, name: 'Ábaco do Sensei' } : profile,
    );
    // A janela volta ao foco: os perfis são relidos.
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await profilesLoaded(dialog, ['Principal', 'Ábaco do Sensei']);
    expect(profileSelect(dialog)).toHaveValue(SENSEI);
    expect(profileSelect(dialog)).toHaveDisplayValue('Ábaco do Sensei');
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([{ name: CHILDREN_NAME }]);
  });

  it('perfil escolhido e depois excluído (lista relida antes de salvar): o valor fica, com o nome lembrado; o 404 volta ao principal', async () => {
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');
    db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
    db.events = db.events.filter((event) => event.profile_id !== SENSEI);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => {
      expect(optionLabels(profileSelect(dialog))).toEqual(['Principal', 'Perfil do Sensei']);
    });
    expect(profileSelect(dialog)).toHaveValue(SENSEI);
    await user.click(saveButton(dialog));
    await within(dialog).findByText(MSG_PROFILE_NOT_FOUND);
    await waitFor(() => {
      expect(profileSelect(dialog)).toHaveValue('main');
    });
    expect(optionLabels(profileSelect(dialog))).toEqual(['Principal']);
  });

  it('presença confirmada com a janela aberta, 409 da trava e salvar de novo com outra situação: só a situação e o nome vão', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    addExam(CHILDREN);
    db.exams = db.exams.map((exam) =>
      exam.event_id === CHILDREN ? { ...exam, status: 'APPROVED' as const } : exam,
    );
    await user.selectOptions(within(dialog).getByRole('combobox', { name: /^Situação/ }), 'CLOSED');
    await user.selectOptions(profileSelect(dialog), 'Principal');
    await user.click(saveButton(dialog));
    await within(dialog).findByText(MSG_EVENT_PROFILE_LOCKED);
    expect(profileSelect(dialog)).toBeDisabled();
    expect(profileSelect(dialog)).toHaveValue(SENSEI);
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: CHILDREN_NAME, status: 'CLOSED', profile_id: 'main' },
      { name: CHILDREN_NAME, status: 'CLOSED' },
    ]);
    expect(db.events.find((event) => event.id === CHILDREN)).toMatchObject({
      status: 'CLOSED',
      profile_id: SENSEI,
    });
  });

  it('outro examinador troca o perfil e a lista é relida com a janela aberta: ela fica no perfil carregado, e salvar o nome não desfaz a troca', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    // Outro examinador troca o perfil para o principal; a lista é relida com a janela aberta.
    db.events = db.events.map((event) =>
      event.id === CHILDREN ? { ...event, profile_id: 'main' } : event,
    );
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => {
      expect(requests.some((request) => request.method === 'GET')).toBe(true);
    });
    // A janela continua no perfil que carregou (vale o que a lista mostrava ao abrir).
    expect(profileSelect(dialog)).toHaveValue(SENSEI);
    await replaceText(user, field(dialog, /^Nome/), 'Exame infantil de dezembro');
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: 'Exame infantil de dezembro' },
    ]);
    expect(db.events.find((event) => event.id === CHILDREN)?.profile_id).toBe('main');
  });
});

describe('qa: has_exams depois de presença e remoção, pela tela (§ 6.3, § 6.5)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('presença confirmada no Dia do exame: em Eventos, o perfil fica só leitura; removida, volta a poder mudar', async () => {
    const { user } = await openEvents();
    // O evento infantil começa sem exames: perfil editável.
    let dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    expect(profileSelect(dialog)).toBeEnabled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();

    await user.click(screen.getByRole('link', { name: 'Dia do exame' }));
    await screen.findByRole('heading', { level: 1, name: 'Dia do exame' });
    const picker = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Evento' });
    await user.selectOptions(picker, CHILDREN);
    const confirm = await screen.findByRole('button', { name: 'Confirmar presença de Ana Souza' });
    await user.click(confirm);
    await screen.findByRole('link', { name: 'Abrir exame de Ana Souza' });

    await user.click(screen.getByRole('link', { name: 'Eventos' }));
    await screen.findByRole('table', { name: 'Eventos' });
    dialog = await openEdit(user, CHILDREN_NAME);
    await waitFor(() => {
      expect(profileSelect(dialog)).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    });
    expect(profileSelect(dialog)).toBeDisabled();
    expect(profileSelect(dialog)).toHaveDisplayValue('Perfil do Sensei');
    await user.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    await dialogGone();

    // Removida a presença no Dia do exame, o evento fica sem exames de novo.
    await user.click(screen.getByRole('link', { name: 'Dia do exame' }));
    await screen.findByRole('heading', { level: 1, name: 'Dia do exame' });
    const picker2 = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Evento' });
    if (picker2.value !== CHILDREN) await user.selectOptions(picker2, CHILDREN);
    await user.click(await screen.findByRole('button', { name: 'Remover presença de Ana Souza' }));
    const removal = await screen.findByRole('dialog', { name: 'Remover presença' });
    const removeButton = await within(removal).findByRole('button', { name: 'Remover presença' });
    await user.click(removeButton);
    await screen.findByRole('button', { name: 'Confirmar presença de Ana Souza' });

    await user.click(screen.getByRole('link', { name: 'Eventos' }));
    await screen.findByRole('table', { name: 'Eventos' });
    dialog = await openEdit(user, CHILDREN_NAME);
    await waitFor(() => {
      expect(profileSelect(dialog)).toBeEnabled();
    });
  });
});

describe('qa: a ficha pela tela usa o perfil do evento (§ 6.4, RN006, #144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('Exame do aluno no "Exame infantil/2026": itens do "Perfil do Sensei", e a marcação grava', async () => {
    const auth = createMockAuth(null);
    await auth.signIn({ email: 'outro@example.com', password: 'senha-teste', role: 'examiner' });
    const other = createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
    await confirmAttendance(other, CHILDREN, ANA);
    const { user } = await renderApp({ route: examPath(CHILDREN, ANA), signedInAs: 'examiner' });
    const buttons = await screen.findAllByRole('button', { name: /^Certo: / });
    expect(buttons.length).toBeGreaterThan(0);
    const [first] = buttons;
    if (!first) throw new Error('sem item na ficha');
    await user.click(first);
    await waitFor(() => {
      expect(first).toHaveAttribute('aria-pressed', 'true');
    });
    const examId = db.exams.find((exam) => exam.event_id === CHILDREN)?.id;
    const [answer] = db.answers.filter((item) => item.exam_id === examId);
    const requirement = db.requirements.find((item) => item.id === answer?.requirement_id);
    expect(requirement?.profile_id).toBe(SENSEI);
    expect(
      screen.queryByText('Item não pertence ao perfil', { exact: false }),
    ).not.toBeInTheDocument();
  });
});

describe('qa: encerrar removendo as presenças (#211) e o perfil', () => {
  beforeEach(() => {
    vi.useFakeTimers(CLOSING_FAKE_CLOCK);
    db = createMockDb({ includeShowcase: true, requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    vi.useRealTimers();
    focusManager.setFocused(undefined);
  });

  it('sem exames decididos depois do encerramento: o perfil do evento volta a poder mudar', async () => {
    const otherExams = db.exams.filter(
      (exam) => exam.event_id === MOCK_EVENT_IDS.open && exam.id !== examIdOf(HELENA),
    );
    expect(otherExams).toEqual([]);
    const { user } = await openEvents();
    const { confirm } = await secondStepWithList(user);
    await user.click(confirm);
    await dialogGone();
    const dialog = await openEdit(user, OPEN_NAME);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    expect(profileSelect(dialog)).toBeEnabled();
  });

  it('com um exame decidido que fica: o perfil continua só leitura', async () => {
    const { user } = await openEvents();
    // Outro exame da Helena, decidido, no mesmo evento: fica depois do encerramento.
    const template = db.exams.find((exam) => exam.id === examIdOf(HELENA));
    if (!template) throw new Error('sem o exame da Helena');
    db.exams.push({ ...template, id: 'decidido', student_id: 'outro-aluno', status: 'APPROVED' });
    const { confirm } = await secondStepWithList(user);
    await user.click(confirm);
    await dialogGone();
    const dialog = await openEdit(user, OPEN_NAME);
    await waitFor(() => {
      expect(profileSelect(dialog)).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    });
    expect(profileSelect(dialog)).toBeDisabled();
  });
});

type Scheme = 'light' | 'dark';

describe.each<Scheme>(['light', 'dark'])(
  'qa: contraste do perfil com recusa no tema %s',
  (scheme) => {
    beforeAll(loadStyles);

    beforeEach(() => {
      window.localStorage.setItem(COLOR_SCHEME_KEY, scheme);
      db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
      server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
    });

    function errorText(dialog: HTMLElement, message: string): HTMLElement {
      return within(dialog).getByText(message);
    }

    function chevronOf(select: HTMLElement) {
      const chevron = select
        .closest('.mantine-Input-wrapper')
        ?.querySelector('.mantine-ComboboxChevron-chevron');
      if (!chevron) throw new Error('O seletor deveria ter a seta.');
      return chevron;
    }

    it('404 no campo editável: mensagem, borda, seta e valor legíveis', async () => {
      const { user } = await openEvents();
      const dialog = await openNew(user);
      await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
      await fillNew(user, dialog, 'Exame dezembro/2026');
      await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');
      db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
      await user.click(saveButton(dialog));
      await within(dialog).findByText(MSG_PROFILE_NOT_FOUND);
      const select = profileSelect(dialog);
      await waitFor(() => {
        expect(select).toHaveValue('main');
      });
      act(() => {
        select.blur();
      });
      const styles = await Styles.now();
      const message = errorText(dialog, MSG_PROFILE_NOT_FOUND);
      expectContrast(
        'mensagem do perfil',
        styles.textColor(message),
        styles.background(message),
        4.5,
      );
      expectContrast(
        'borda do perfil com erro',
        styles.borderColor(select),
        styles.background(select.parentElement!),
        3,
      );
      expectContrast(
        'seta do perfil com erro',
        styles.textColor(chevronOf(select)),
        styles.background(select),
        3,
      );
      expectContrast(
        'valor do perfil com erro',
        styles.textColor(select),
        styles.background(select),
        4.5,
      );
    });

    it('409 da trava no campo só leitura: mensagem, seta e valor legíveis', async () => {
      const { user } = await openEvents();
      const dialog = await openEdit(user, CHILDREN_NAME);
      await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
      addExam(CHILDREN);
      await user.selectOptions(profileSelect(dialog), 'Principal');
      await user.click(saveButton(dialog));
      await within(dialog).findByText(MSG_EVENT_PROFILE_LOCKED);
      const select = profileSelect(dialog);
      expect(select).toBeDisabled();
      const styles = await Styles.now();
      const message = errorText(dialog, MSG_EVENT_PROFILE_LOCKED);
      expectContrast(
        'mensagem da trava',
        styles.textColor(message),
        styles.background(message),
        4.5,
      );
      expectContrast(
        'seta do perfil travado com erro',
        styles.textColor(chevronOf(select)),
        styles.background(select),
        3,
      );
      expectContrast(
        'valor do perfil travado com erro',
        styles.textColor(select),
        styles.background(select),
        4.5,
      );
      const outside = select.closest<HTMLElement>('.mantine-Input-wrapper')?.parentElement;
      if (!outside) throw new Error('sem o contorno do campo');
      expectContrast(
        'borda do perfil travado com erro',
        styles.borderColor(select),
        styles.background(outside),
        3,
      );
    });

    it('só leitura sem recusa: a borda do campo continua visível', async () => {
      const { user } = await openEvents();
      const dialog = await openEdit(user, CLOSED_NAME);
      const select = profileSelect(dialog);
      await waitFor(() => {
        expect(select).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
      });
      const styles = await Styles.now();
      const outside = select.closest<HTMLElement>('.mantine-Input-wrapper')?.parentElement;
      if (!outside) throw new Error('sem o contorno do campo');
      expectContrast(
        'borda do perfil só leitura',
        styles.borderColor(select),
        styles.background(outside),
        3,
      );
    });
  },
);

describe('qa: lista atrasada depois da troca de perfil feita nesta sessão (#212, #144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('a janela reaberta mostra o perfil gravado, não o da leitura atrasada; salvar sem mexer não manda o perfil', async () => {
    const { user } = await openEvents();
    const frozen = db.events.map((event) => ({
      ...event,
      profile_id: event.profile_id ?? 'main',
      has_exams: false,
    }));
    let dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    // De agora em diante, a lista vem atrasada (o Scan ainda sem a troca).
    server.use(http.get(EVENTS_URL, () => HttpResponse.json(frozen)));
    await user.selectOptions(profileSelect(dialog), 'Principal');
    await user.click(saveButton(dialog));
    await dialogGone();
    const requests = recordRequests();
    dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog, ['Principal', 'Perfil do Sensei']);
    expect(profileSelect(dialog)).toHaveValue('main');
    expect(profileSelect(dialog)).toBeEnabled();
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([{ name: CHILDREN_NAME }]);
    expect(db.events.find((event) => event.id === CHILDREN)?.profile_id).toBe('main');
  });

  it('a lista de Eventos não mostra o perfil (sem coluna nova)', async () => {
    await openEvents();
    const table = screen.getByRole('table', { name: 'Eventos' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Nome', 'Data do exame', 'Situação', 'Ações']);
    expect(within(table).queryByText(/Perfil do Sensei|Principal/)).not.toBeInTheDocument();
  });
});
