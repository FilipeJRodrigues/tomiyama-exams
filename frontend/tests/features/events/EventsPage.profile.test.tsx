/**
 * Events screen (§ 6.5, RN016; #144, step 4d-2b): the requirement profile in "Novo evento" and
 * "Editar evento". The select offers the ready profiles in the order of the API (the main one as
 * "Principal"; a profile copying or being deleted is not offered), starts on the main one (new)
 * or on the event's own (edit), and is read only with the reason once the event has exams. The
 * `POST` carries `profile_id` only for a profile other than the main one; the `PUT` only when
 * the examiner changed it from the one the dialog opened with. The refusals of the profile show in
 * the field, with the focus there when it was lost; while the profiles load, or after their load
 * failed, the form is still saved with the current profile.
 *
 * The state while a request is on its way is checked with the response held (`gate`), never
 * with a delay.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MSG_EVENT_PROFILE_COPYING,
  MSG_EVENT_PROFILE_DELETING,
  MSG_EVENT_PROFILE_LOCKED,
  MSG_PROFILE_NOT_FOUND,
} from '../../../src/api/queries';
import { MAIN_PROFILE } from '../../../src/api/types';
import {
  PROFILES_LOADING,
  PROFILE_HELP,
  PROFILE_LOCKED_REASON,
} from '../../../src/features/events/eventFormModel';
import {
  MOCK_EVENT_IDS,
  MOCK_PROFILE_IDS,
  createMockDb,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';
import { renderApp } from '../../render';
import { setViewportWidth } from '../../viewport';
import {
  EVENTS_URL,
  dialogGone,
  field,
  gate,
  openEdit,
  openEvents,
  openNew,
  recordRequests,
  replaceText,
  rowNames,
  statusSelect,
  writes,
} from './helpers';

const PROFILES_URL = `${TEST_API_URL}/requirement-profiles`;
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;
const CHILDREN = MOCK_EVENT_IDS.openProfile;
const CHILDREN_NAME = 'Exame infantil/2026';
const OPEN_NAME = 'Exame novembro/2026';
const CLOSED_NAME = 'Exame março/2026';
const READY_LABELS = ['Principal', 'Perfil do Sensei'];
const SYSTEM_BUSY = 'Sistema ocupado no momento. Tente de novo em instantes.';

let db: MockDb;

function stored(id: string) {
  const event = db.events.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`sem o evento ${id}`);
  return event;
}

function storedByName(name: string) {
  const event = db.events.find((candidate) => candidate.name === name);
  if (!event) throw new Error(`sem o evento ${name}`);
  return event;
}

function profileSelect(dialog: HTMLElement): HTMLSelectElement {
  return within(dialog).getByRole<HTMLSelectElement>('combobox', {
    name: /^Perfil de requisitos/,
  });
}

function optionLabels(select: HTMLSelectElement): string[] {
  return Array.from(select.options).map((option) => option.textContent);
}

/** The ready profiles came: the options are the ones of the list. */
async function profilesLoaded(dialog: HTMLElement, labels: readonly string[] = READY_LABELS) {
  await waitFor(() => {
    expect(optionLabels(profileSelect(dialog))).toEqual(labels);
  });
}

function saveButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: 'Salvar' });
}

/** The alert above the fields, the one of every refusal that is not about the profile. */
function formAlert(dialog: HTMLElement): HTMLElement | null {
  return within(dialog).queryByText('Não foi possível salvar');
}

/** An exam of the event, as a confirmed attendance leaves it (`has_exams`, RN016). */
function addExam(eventId: string) {
  const [first] = db.exams;
  if (!first) throw new Error('sem exame no simulador');
  db.exams.push({ ...first, id: `exame-${eventId}`, event_id: eventId, status: 'IN_PROGRESS' });
}

/**
 * jsdom does not apply the HTML "focus fixup" rule: in a browser, a focused button that becomes
 * disabled (Mantine's `loading`) loses the focus to the body. This does the same here.
 */
function emulateFocusFixup(): () => void {
  const observer = new MutationObserver(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLButtonElement) || !active.disabled) return;
    const temp = document.createElement('div');
    temp.tabIndex = -1;
    document.body.append(temp);
    temp.focus();
    temp.remove();
  });
  observer.observe(document.body, {
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  });
  return () => {
    observer.disconnect();
  };
}

async function fillNew(user: UserEvent, dialog: HTMLElement, name: string) {
  await replaceText(user, field(dialog, /^Nome/), name);
  await user.type(field(dialog, /^Data do exame/), '2026-12-05');
}

/**
 * Holds the next write of an event (`POST /events` or `PUT /events/{id}`) until `open()`; then it
 * answers `answer()`, or the simulator answers. Only the first request is held: a new try goes
 * to the simulator.
 */
function holdOnce(method: 'post' | 'put', answer?: () => Response): { open: () => void } {
  const held = gate();
  const url = method === 'post' ? EVENTS_URL : `${EVENTS_URL}/:id`;
  server.use(
    http[method](
      url,
      async () => {
        await held.wait;
        return answer ? answer() : undefined;
      },
      { once: true },
    ),
  );
  return { open: held.release };
}

/**
 * Clicks "Salvar" with the request held (`holdOnce`): "Salvar" turns disabled while it goes, and
 * the browser takes the focus away from it (`emulateFocusFixup`). Then lets the refusal come and
 * waits for its `message` and for "Salvar" to be back.
 */
async function refused(
  user: UserEvent,
  dialog: HTMLElement,
  request: { open: () => void },
  message: string,
) {
  await user.click(saveButton(dialog));
  await waitFor(() => {
    expect(saveButton(dialog)).toBeDisabled();
  });
  request.open();
  const alert = await within(dialog).findByRole('alert');
  expect(alert).toHaveTextContent(message);
  await waitFor(() => {
    expect(saveButton(dialog)).toBeEnabled();
  });
  return alert;
}

let stopFixup: () => void = () => undefined;

beforeEach(() => {
  db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  stopFixup = emulateFocusFixup();
});

afterEach(() => {
  stopFixup();
});

describe('events screen, requirement profile of a new event (§ 6.5, #144)', () => {
  it('rn016 offers only the ready profiles, starting on "Principal", after the status', async () => {
    const { user } = await openEvents();
    const dialog = await openNew(user);
    const select = profileSelect(dialog);

    await profilesLoaded(dialog);
    expect(select).toHaveValue('main');
    expect(select).toHaveDisplayValue('Principal');
    expect(select).toBeEnabled();
    // "Perfil de verão" is copying: not offered (§ 6.5).
    expect(optionLabels(select)).not.toContain('Perfil de verão (copiando)');
    expect(select).toHaveAccessibleDescription(PROFILE_HELP);

    // The order of the screen is the order of the Tab: name, date, status, profile, buttons.
    expect(field(dialog, /^Nome/)).toHaveFocus();
    await user.tab();
    expect(field(dialog, /^Data do exame/)).toHaveFocus();
    await user.tab();
    expect(statusSelect(dialog)).toHaveFocus();
    await user.tab();
    expect(select).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    await user.tab();
    expect(saveButton(dialog)).toHaveFocus();
  });

  it('rn016 the POST of the main profile carries no profile_id (the body as always)', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openNew(user);
    await profilesLoaded(dialog);
    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.click(saveButton(dialog));
    await dialogGone();

    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: 'Exame dezembro/2026', exam_date: '2026-12-05', status: 'OPEN' },
    ]);
    expect(storedByName('Exame dezembro/2026').profile_id).toBe('main');
  });

  it('rn016 the POST of another profile carries its profile_id', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openNew(user);
    await profilesLoaded(dialog);
    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');
    await user.click(saveButton(dialog));
    await dialogGone();

    expect(writes(requests).map((request) => request.body)).toEqual([
      {
        name: 'Exame dezembro/2026',
        exam_date: '2026-12-05',
        status: 'OPEN',
        profile_id: SENSEI,
      },
    ]);
    expect(storedByName('Exame dezembro/2026').profile_id).toBe(SENSEI);
    expect(rowNames()).toContain('Exame dezembro/2026');
  });

  it('a profile chosen and then the main one again: no profile_id', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openNew(user);
    await profilesLoaded(dialog);
    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');
    await user.selectOptions(profileSelect(dialog), 'Principal');
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: 'Exame dezembro/2026', exam_date: '2026-12-05', status: 'OPEN' },
    ]);
  });
});

describe('events screen, requirement profile of an edit (§ 6.5, #144)', () => {
  it('rn016 "Exame infantil/2026" opens on "Perfil do Sensei"; unchanged, the PUT has no profile_id', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);
    const select = profileSelect(dialog);
    await profilesLoaded(dialog);

    expect(select).toHaveValue(SENSEI);
    expect(select).toHaveDisplayValue('Perfil do Sensei');
    expect(select).toBeEnabled();
    expect(select).toHaveAccessibleDescription(PROFILE_HELP);

    await replaceText(user, field(dialog, /^Nome/), 'Exame infantil de dezembro');
    await user.click(saveButton(dialog));
    await dialogGone();

    expect(writes(requests)).toEqual([
      {
        method: 'PUT',
        url: `${EVENTS_URL}/${CHILDREN}`,
        body: { name: 'Exame infantil de dezembro' },
      },
    ]);
    expect(stored(CHILDREN)).toMatchObject({
      name: 'Exame infantil de dezembro',
      profile_id: SENSEI,
    });
  });

  it('rn016 a profile changed goes in the PUT', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog);
    await user.selectOptions(profileSelect(dialog), 'Principal');
    await user.click(saveButton(dialog));
    await dialogGone();

    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: CHILDREN_NAME, profile_id: 'main' },
    ]);
    expect(stored(CHILDREN).profile_id).toBe('main');

    // The list has the new profile: the next opening starts on it.
    const again = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(again);
    expect(profileSelect(again)).toHaveValue('main');
  });

  it('rn016 changed and chosen back before saving counts as not changed', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog);
    await user.selectOptions(profileSelect(dialog), 'Principal');
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([{ name: CHILDREN_NAME }]);
  });

  it('another examiner changed the profile with the dialog open: saving the name keeps it', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog);
    db.events = db.events.map((event) =>
      event.id === CHILDREN ? { ...event, profile_id: 'main' } : event,
    );
    await replaceText(user, field(dialog, /^Nome/), 'Exame infantil');
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([{ name: 'Exame infantil' }]);
    expect(stored(CHILDREN)).toMatchObject({ name: 'Exame infantil', profile_id: 'main' });
  });

  it('rn016 with exams the profile is read only, with the reason; the PUT never carries it', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CLOSED_NAME);
    const select = profileSelect(dialog);
    await waitFor(() => {
      expect(select).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    });

    expect(select).toBeDisabled();
    expect(select).toHaveValue('main');
    expect(select).toHaveDisplayValue('Principal');
    expect(optionLabels(select)).toEqual(['Principal']);
    expect(within(dialog).getByText(PROFILE_LOCKED_REASON)).toBeVisible();
    // The reason wraps instead of being cut (390 px, zoom of 200%).
    expect(within(dialog).getByText(PROFILE_LOCKED_REASON)).toHaveStyle({
      overflowWrap: 'anywhere',
    });

    // The Tab goes from the status to the buttons: a disabled select takes no focus.
    statusSelect(dialog).focus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Cancelar' })).toHaveFocus();

    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([{ name: CLOSED_NAME }]);
  });

  it('rn016 "Exame infantil/2026" with an attendance: read only on "Perfil do Sensei"', async () => {
    addExam(CHILDREN);
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    const select = profileSelect(dialog);
    await waitFor(() => {
      expect(select).toHaveDisplayValue('Perfil do Sensei');
    });
    expect(select).toBeDisabled();
    expect(select).toHaveValue(SENSEI);
    expect(select).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
  });

  it('the event without has_exams (an API from before it) is not read only', async () => {
    server.use(
      http.get(EVENTS_URL, () =>
        HttpResponse.json(
          db.events.map((event) => ({ ...event, profile_id: event.profile_id ?? 'main' })),
        ),
      ),
    );
    const { user } = await openEvents();
    const dialog = await openEdit(user, CLOSED_NAME);
    await profilesLoaded(dialog);
    expect(profileSelect(dialog)).toBeEnabled();
  });
});

describe('events screen, refusals of the profile (§ 6.5, #144)', () => {
  it('404 on a new event: the message in the field, back to "Principal", focus on the field, new try', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openNew(user);
    await profilesLoaded(dialog);
    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');
    // Another examiner deleted it meanwhile.
    db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);

    const alert = await refused(user, dialog, holdOnce('post'), MSG_PROFILE_NOT_FOUND);
    const select = profileSelect(dialog);
    expect(alert).toHaveTextContent(MSG_PROFILE_NOT_FOUND);
    expect(select).toHaveAccessibleDescription(expect.stringContaining(MSG_PROFILE_NOT_FOUND));
    expect(formAlert(dialog)).not.toBeInTheDocument();
    await waitFor(() => {
      expect(select).toHaveValue('main');
    });
    expect(optionLabels(select)).toEqual(['Principal']);
    expect(within(dialog).getByText(MSG_PROFILE_NOT_FOUND)).toBeVisible();
    expect(select).toHaveFocus();
    expect(field(dialog, /^Nome/)).toHaveValue('Exame dezembro/2026');

    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      {
        name: 'Exame dezembro/2026',
        exam_date: '2026-12-05',
        status: 'OPEN',
        profile_id: SENSEI,
      },
      { name: 'Exame dezembro/2026', exam_date: '2026-12-05', status: 'OPEN' },
    ]);
    expect(storedByName('Exame dezembro/2026').profile_id).toBe('main');
  });

  it('404 on an edit: back to the loaded profile, the message stays; the new try has no profile_id', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    await profilesLoaded(dialog);
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');
    db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);

    await refused(user, dialog, holdOnce('put'), MSG_PROFILE_NOT_FOUND);
    await waitFor(() => {
      expect(profileSelect(dialog)).toHaveValue('main');
    });
    expect(within(dialog).getByText(MSG_PROFILE_NOT_FOUND)).toBeVisible();
    expect(profileSelect(dialog)).toHaveFocus();

    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: OPEN_NAME, profile_id: SENSEI },
      { name: OPEN_NAME },
    ]);
    expect(stored(MOCK_EVENT_IDS.open).profile_id ?? 'main').toBe('main');
  });

  it('409 of a profile being deleted: the message stays, the profile leaves the options and the field goes back', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    await profilesLoaded(dialog);
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');
    db.requirementProfiles = db.requirementProfiles.map((profile) =>
      profile.id === SENSEI
        ? { ...profile, status: 'DELETING', delete_updated_at: '2026-12-12T10:00:00+00:00' }
        : profile,
    );

    await refused(user, dialog, holdOnce('put'), MSG_EVENT_PROFILE_DELETING);
    expect(formAlert(dialog)).not.toBeInTheDocument();
    // The profiles are read again: "Perfil do Sensei" is being deleted, no longer an option.
    await waitFor(() => {
      expect(profileSelect(dialog)).toHaveValue('main');
    });
    expect(optionLabels(profileSelect(dialog))).toEqual(['Principal']);
    expect(within(dialog).getByText(MSG_EVENT_PROFILE_DELETING)).toBeVisible();
    expect(profileSelect(dialog)).toHaveFocus();

    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: OPEN_NAME, profile_id: SENSEI },
      { name: OPEN_NAME },
    ]);
  });

  it('409 of a profile copying: the message in the field; still ready in the list, it stays chosen', async () => {
    const request = holdOnce('put', () =>
      HttpResponse.json({ message: MSG_EVENT_PROFILE_COPYING }, { status: 409 }),
    );
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, OPEN_NAME);
    await profilesLoaded(dialog);
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');

    await refused(user, dialog, request, MSG_EVENT_PROFILE_COPYING);
    const select = profileSelect(dialog);
    expect(select).toHaveAccessibleDescription(expect.stringContaining(MSG_EVENT_PROFILE_COPYING));
    expect(formAlert(dialog)).not.toBeInTheDocument();
    expect(select).toHaveFocus();
    // The profiles read again still have it ready: the choice stays, for a new try.
    await profilesLoaded(dialog);
    expect(select).toHaveValue(SENSEI);

    // Another profile chosen: the message was about the one before.
    await user.selectOptions(select, 'Principal');
    expect(within(dialog).queryByText(MSG_EVENT_PROFILE_COPYING)).not.toBeInTheDocument();
    await user.selectOptions(select, 'Perfil do Sensei');
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: OPEN_NAME, profile_id: SENSEI },
      { name: OPEN_NAME, profile_id: SENSEI },
    ]);
    expect(stored(MOCK_EVENT_IDS.open).profile_id).toBe(SENSEI);
  });

  it('409 of a copying profile that the list showed ready: the real 409 of the simulator', async () => {
    // A list behind the copy (it should not happen: a profile only goes from copying to ready).
    server.use(
      http.get(
        PROFILES_URL,
        () =>
          // In the order of the API: the main one, then by name.
          HttpResponse.json([
            MAIN_PROFILE,
            ...[...db.requirementProfiles]
              .reverse()
              .map((profile) => ({ ...profile, status: 'READY' })),
          ]),
        { once: true },
      ),
    );
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await profilesLoaded(dialog, ['Principal', 'Perfil de verão', 'Perfil do Sensei']);
    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.selectOptions(profileSelect(dialog), 'Perfil de verão');

    await refused(user, dialog, holdOnce('post'), MSG_EVENT_PROFILE_COPYING);
    expect(profileSelect(dialog)).toHaveFocus();
    expect(db.events.some((event) => event.name === 'Exame dezembro/2026')).toBe(false);
    expect(profileSelect(dialog)).toHaveValue(SUMMER);
  });

  it('409 of the lock: the message in the field, read only on the loaded profile, focus on "Salvar"; the new try saves the rest', async () => {
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog);
    // An attendance confirmed after the list was read: `has_exams` is old.
    addExam(CHILDREN);
    await replaceText(user, field(dialog, /^Nome/), 'Exame infantil de dezembro');
    await user.selectOptions(profileSelect(dialog), 'Principal');

    const alert = await refused(user, dialog, holdOnce('put'), MSG_EVENT_PROFILE_LOCKED);
    const select = profileSelect(dialog);
    expect(alert).toHaveTextContent(MSG_EVENT_PROFILE_LOCKED);
    expect(formAlert(dialog)).not.toBeInTheDocument();
    expect(select).toBeDisabled();
    expect(select).toHaveValue(SENSEI);
    expect(select).toHaveDisplayValue('Perfil do Sensei');
    expect(select).toHaveAccessibleDescription(MSG_EVENT_PROFILE_LOCKED);
    // The API's message says it: the reason is not repeated under it.
    expect(within(dialog).queryByText(PROFILE_LOCKED_REASON)).not.toBeInTheDocument();
    expect(saveButton(dialog)).toHaveFocus();
    // Nothing was written, not even the name.
    expect(stored(CHILDREN)).toMatchObject({ name: CHILDREN_NAME, profile_id: SENSEI });
    expect(field(dialog, /^Nome/)).toHaveValue('Exame infantil de dezembro');

    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: 'Exame infantil de dezembro', profile_id: 'main' },
      { name: 'Exame infantil de dezembro' },
    ]);
    expect(stored(CHILDREN)).toMatchObject({
      name: 'Exame infantil de dezembro',
      profile_id: SENSEI,
    });

    // The list now says the event has exams: the next opening is read only from the start.
    const again = await openEdit(user, 'Exame infantil de dezembro');
    await waitFor(() => {
      expect(profileSelect(again)).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    });
    expect(profileSelect(again)).toBeDisabled();
  });

  it('409 of the lock with the name kept: the reason comes back while the new try goes', async () => {
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog);
    addExam(CHILDREN);
    await user.selectOptions(profileSelect(dialog), 'Principal');
    await refused(user, dialog, holdOnce('put'), MSG_EVENT_PROFILE_LOCKED);

    const held = gate();
    server.use(
      http.put(
        `${EVENTS_URL}/:id`,
        async () => {
          await held.wait;
          return undefined;
        },
        { once: true },
      ),
    );
    await user.click(saveButton(dialog));
    await waitFor(() => {
      expect(saveButton(dialog)).toHaveAttribute('data-loading', 'true');
    });
    expect(within(dialog).queryByText(MSG_EVENT_PROFILE_LOCKED)).not.toBeInTheDocument();
    expect(profileSelect(dialog)).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    expect(profileSelect(dialog)).toBeDisabled();
    held.release();
    await dialogGone();
  });

  it('400 of the profile (not sent by the screen): the message in the field and its focus', async () => {
    const message = 'Perfil: valor inválido';
    const request = holdOnce('post', () => HttpResponse.json({ message }, { status: 400 }));
    const { user } = await openEvents();
    const dialog = await openNew(user);
    await profilesLoaded(dialog);
    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.selectOptions(profileSelect(dialog), 'Perfil do Sensei');

    await refused(user, dialog, request, message);
    expect(profileSelect(dialog)).toHaveAccessibleDescription(expect.stringContaining(message));
    expect(formAlert(dialog)).not.toBeInTheDocument();
    expect(profileSelect(dialog)).toHaveFocus();
    expect(profileSelect(dialog)).toHaveValue(SENSEI);

    await user.click(saveButton(dialog));
    await dialogGone();
    expect(storedByName('Exame dezembro/2026').profile_id).toBe(SENSEI);
  });

  it('the other refusals stay above the fields, as before', async () => {
    const message = 'Outra alteração está em andamento. Tente de novo.';
    server.use(
      http.put(`${EVENTS_URL}/:id`, () => HttpResponse.json({ message }, { status: 409 }), {
        once: true,
      }),
    );
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    await profilesLoaded(dialog);
    await user.selectOptions(profileSelect(dialog), 'Principal');
    await user.click(saveButton(dialog));

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível salvar');
    expect(alert).toHaveTextContent(message);
    expect(profileSelect(dialog)).not.toHaveAccessibleDescription(expect.stringContaining(message));
    expect(profileSelect(dialog)).toHaveValue('main');
    expect(profileSelect(dialog)).toBeEnabled();
    expect(within(dialog).getByRole('form', { name: 'Editar evento' })).toHaveAccessibleDescription(
      expect.stringContaining(message),
    );
  });
});

describe('events screen, profiles loading or failing (§ 6.5, #144)', () => {
  it('while the profiles load: "Principal" with the loading line; the form is saved with it', async () => {
    const held = gate();
    server.use(
      http.get(PROFILES_URL, async () => {
        await held.wait;
        return undefined;
      }),
    );
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openNew(user);
    const select = profileSelect(dialog);

    expect(select).toHaveValue('main');
    expect(optionLabels(select)).toEqual(['Principal']);
    expect(select).toBeEnabled();
    await waitFor(() => {
      expect(within(dialog).getByText(PROFILES_LOADING)).toBeVisible();
    });
    expect(select).toHaveAccessibleDescription(expect.stringContaining(PROFILES_LOADING));

    await fillNew(user, dialog, 'Exame dezembro/2026');
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([
      { name: 'Exame dezembro/2026', exam_date: '2026-12-05', status: 'OPEN' },
    ]);
    held.release();
  });

  it('while the profiles load on an edit: the event’s own, unnamed until they come', async () => {
    const held = gate();
    server.use(
      http.get(PROFILES_URL, async () => {
        await held.wait;
        return undefined;
      }),
    );
    const { user } = await openEvents();
    const dialog = await openEdit(user, CHILDREN_NAME);
    const select = profileSelect(dialog);
    expect(select).toHaveValue(SENSEI);
    expect(select).toHaveDisplayValue('Perfil atual do evento');
    await waitFor(() => {
      expect(within(dialog).getByText(PROFILES_LOADING)).toBeVisible();
    });

    held.release();
    await profilesLoaded(dialog);
    expect(select).toHaveDisplayValue('Perfil do Sensei');
    expect(within(dialog).queryByText(PROFILES_LOADING)).not.toBeInTheDocument();
  });

  it('a failed load: the message and "Tentar de novo"; the form is still saved with the current profile', async () => {
    server.use(
      http.get(PROFILES_URL, () => HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 })),
    );
    const { user } = await openEvents();
    const requests = recordRequests();
    const dialog = await openEdit(user, CHILDREN_NAME);

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Não foi possível carregar os perfis de requisitos.');
    expect(alert).toHaveTextContent(SYSTEM_BUSY);
    expect(within(alert).getByRole('button', { name: 'Tentar de novo' })).toBeEnabled();
    const select = profileSelect(dialog);
    expect(select).toHaveValue(SENSEI);
    expect(select).toHaveDisplayValue('Perfil atual do evento');
    expect(within(dialog).queryByText(PROFILES_LOADING)).not.toBeInTheDocument();

    await replaceText(user, field(dialog, /^Nome/), 'Exame infantil');
    await user.click(saveButton(dialog));
    await dialogGone();
    expect(writes(requests).map((request) => request.body)).toEqual([{ name: 'Exame infantil' }]);
    expect(stored(CHILDREN)).toMatchObject({ name: 'Exame infantil', profile_id: SENSEI });
  });

  it('"Tentar de novo" loads the profiles and gives the focus to the field', async () => {
    server.use(
      http.get(PROFILES_URL, () => HttpResponse.json({ message: SYSTEM_BUSY }, { status: 503 }), {
        once: true,
      }),
    );
    const { user } = await openEvents();
    const dialog = await openNew(user);
    const alert = await within(dialog).findByRole('alert');
    expect(profileSelect(dialog)).toHaveValue('main');

    await user.click(within(alert).getByRole('button', { name: 'Tentar de novo' }));
    await profilesLoaded(dialog);
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(profileSelect(dialog)).toHaveFocus();
  });
});

describe('events screen, profile on the phone (§ 6.7)', () => {
  it('at 390 px the dialog is full screen; the read-only reason is the field’s description and wraps', async () => {
    setViewportWidth(390);
    const { user } = await renderApp({ route: '/eventos', signedInAs: 'examiner' });
    await screen.findByRole('list', { name: 'Eventos' });
    const dialog = await openEdit(user, CLOSED_NAME);
    expect(dialog).toHaveAttribute('data-full-screen', 'true');
    const select = profileSelect(dialog);
    await waitFor(() => {
      expect(select).toHaveAccessibleDescription(PROFILE_LOCKED_REASON);
    });
    // No width of its own: the field takes the width of the form.
    const root = select.closest('.mantine-NativeSelect-root');
    expect(root).not.toBeNull();
    expect(root?.getAttribute('style') ?? '').not.toMatch(/width/);
    expect(within(dialog).getByText(PROFILE_LOCKED_REASON)).toHaveStyle({
      overflowWrap: 'anywhere',
    });
    act(() => {
      select.blur();
    });
  });
});
