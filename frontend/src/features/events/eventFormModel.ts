/**
 * Values, client checks and API bodies of the event form (§ 6.5, model in § 3.4, RN016).
 *
 * The checks here are a convenience: the API validates the same fields (and refuses another
 * `exam_date` on an edit, or a profile that does not exist, is not ready or may no longer change)
 * and its message is the one that counts (shown in the dialog).
 */
import { ApiError } from '../../api/client';
import { isEventProfileLocked, isEventProfileUnusable, profileIdOf } from '../../api/queries';
import {
  MAIN_PROFILE,
  MAIN_PROFILE_ID,
  type EventCreateInput,
  type EventStatus,
  type EventUpdateInput,
  type ExamEvent,
  type RequirementProfile,
} from '../../api/types';
import { parseIsoDate } from '../../lib/dates';
import { EVENT_STATUS_LABELS } from '../../lib/labels';
import { profileOptionLabel } from '../requirements/profileText';

/** Limit of `domain/events.py` (`MAX_NAME`). */
export const MAX_EVENT_NAME_LENGTH = 80;

export interface EventFormValues {
  name: string;
  /** `AAAA-MM-DD`, or `''` until chosen. Read only on an edit (it never changes). */
  examDate: string;
  status: EventStatus;
  /**
   * The requirement profile of the event's exam sheets (§ 3.2.1, RN016, #144): the main one on a
   * new event; the event's on an edit. Read only once the event has exams.
   */
  profileId: string;
}

export type EventField = keyof EventFormValues;
export type EventFormErrors = Partial<Record<EventField, string>>;

/** Order of the fields on the screen (focus goes to the first invalid one). */
export const FIELD_ORDER: readonly EventField[] = ['name', 'examDate', 'status', 'profileId'];

export const STATUS_OPTIONS: readonly { value: EventStatus; label: string }[] = (
  Object.keys(EVENT_STATUS_LABELS) as EventStatus[]
).map((status) => ({ value: status, label: EVENT_STATUS_LABELS[status] }));

/**
 * Effect of the status (RN016, RN008a), shown next to the field. Closing needs no exam in
 * progress (#198): the API refuses it with 409, shown as the form error.
 */
export const STATUS_HELP =
  'Só é possível encerrar sem exames em andamento. Encerrado, o evento não aceita presença nem marcação; pode ser reaberto depois.';

/** What the profile of the event is for, next to the field (§ 3.4, RN016). */
export const PROFILE_HELP =
  'Os requisitos da ficha dos exames deste evento. Não muda depois que o evento tem exames.';

/**
 * Why the profile is read only (RN016, § 6.5): the event has exams. Shown under the field, which
 * it describes (a screen reader says it with the field).
 */
export const PROFILE_LOCKED_REASON =
  'O perfil não pode ser alterado depois que o evento tem exames.';

/** While the profiles load: the field already shows the current one. */
export const PROFILES_LOADING = 'Carregando os perfis de requisitos…';

/** The title of the load error of the profiles, under the field. */
export const PROFILES_LOAD_ERROR = 'Não foi possível carregar os perfis de requisitos';

/**
 * The option of a profile whose name the screen does not know: the event's own, while the profiles
 * load, after their load failed or when the list does not have it (it should).
 */
export const UNKNOWN_PROFILE_LABEL = 'Perfil atual do evento';

export function isEventStatus(value: string): value is EventStatus {
  return value in EVENT_STATUS_LABELS;
}

/** `Aberto`, `Encerrado`. */
export function statusLabel(status: EventStatus): string {
  return EVENT_STATUS_LABELS[status];
}

/** Values of a new event: no name or date yet, open (the API default), the main profile. */
export function newEventValues(): EventFormValues {
  return { name: '', examDate: '', status: 'OPEN', profileId: MAIN_PROFILE_ID };
}

/** Values of an existing event (edit dialog); an event without a profile is the main one's. */
export function eventValuesOf(event: ExamEvent): EventFormValues {
  return {
    name: event.name,
    examDate: event.exam_date,
    status: event.status,
    profileId: profileIdOf(event),
  };
}

/**
 * Body of `POST /events`. `profile_id` only for a profile other than the main one: without it
 * the API uses the main one (#144), and the body of an event of the main profile stays as it was.
 */
export function createInputOf(values: EventFormValues): EventCreateInput {
  const input: EventCreateInput = {
    name: values.name.trim(),
    exam_date: values.examDate,
    status: values.status,
  };
  return values.profileId === MAIN_PROFILE_ID ? input : { ...input, profile_id: values.profileId };
}

/**
 * Body of `PUT /events/{id}`: the name and, only when the examiner changed them, the status
 * (RN016, #212) and the profile (#144). `loaded`: the values the dialog opened with
 * (`eventValuesOf` of the event as the list showed it then), never the list read again with the
 * dialog open, which may already bring another examiner's closing, reopening or change of
 * profile. Without `status` the API keeps the stored one, so saving only a new name does not undo
 * that change (not on a new try after a 409 either); without `profile_id`, the stored profile, so
 * a new name neither undoes another examiner's change of profile nor is refused because the event
 * got exams meanwhile. Changing a field and choosing the loaded value again before saving counts
 * as not changed. The date never changes, so it is not sent.
 */
export function updateInputOf(values: EventFormValues, loaded: EventFormValues): EventUpdateInput {
  const input: EventUpdateInput = { name: values.name.trim() };
  if (values.status !== loaded.status) input.status = values.status;
  if (values.profileId !== loaded.profileId) input.profile_id = values.profileId;
  return input;
}

/** An option of the profile select. */
export interface ProfileChoice {
  value: string;
  label: string;
}

/**
 * The label of a profile in the select: its name (with its state when it is not ready,
 * `profileOptionLabel`), as the list has it or, when the list no longer has it, as it was when
 * the examiner chose it (`remembered`). The main one is always "Principal"; any other the screen
 * does not know is `UNKNOWN_PROFILE_LABEL`.
 */
export function profileChoiceLabel(
  id: string,
  listed: readonly RequirementProfile[] | undefined,
  remembered: RequirementProfile | null = null,
): string {
  const profile =
    listed?.find((item) => item.id === id) ?? (remembered?.id === id ? remembered : undefined);
  if (profile) return profileOptionLabel(profile);
  if (id === MAIN_PROFILE_ID) return profileOptionLabel(MAIN_PROFILE);
  return UNKNOWN_PROFILE_LABEL;
}

/**
 * The options of the profile select (§ 6.5): the ready profiles, in the order of the API (the
 * main one first, then by name); a profile copying or being deleted is not offered. The current
 * value is always among them, at the end when it is not a ready one (the profiles still loading,
 * their load failed, the event's own profile not ready, or the one chosen stopped being ready
 * meanwhile): the value never goes away from the field behind the examiner's back, and the API
 * says why it cannot be used.
 */
export function profileChoices(
  listed: readonly RequirementProfile[] | undefined,
  currentId: string,
  remembered: RequirementProfile | null = null,
): ProfileChoice[] {
  const ready = (listed ?? []).filter((profile) => profile.status === 'READY');
  const choices = ready.map((profile) => ({
    value: profile.id,
    label: profileOptionLabel(profile),
  }));
  if (ready.some((profile) => profile.id === currentId)) return choices;
  return [
    ...choices,
    { value: currentId, label: profileChoiceLabel(currentId, listed, remembered) },
  ];
}

/**
 * Whether the profiles read have `id` ready: the only ones an event may choose. `undefined` while
 * they are not known (loading, or their load failed): nothing to say then.
 */
export function isReadyProfile(
  listed: readonly RequirementProfile[] | undefined,
  id: string,
): boolean | undefined {
  if (listed === undefined) return undefined;
  return listed.some((profile) => profile.id === id && profile.status === 'READY');
}

/**
 * A refusal of the API about the profile field (#144), shown in the field instead of above the
 * form: the profile chosen does not exist (404), is copying or being deleted (409)
 * (`isEventProfileUnusable`); the event has exams (409, `isEventProfileLocked`); or the 400 of
 * its format ("Perfil: …", which the screen does not send).
 */
export function isProfileRefusal(error: unknown): boolean {
  if (isEventProfileUnusable(error) || isEventProfileLocked(error)) return true;
  return error instanceof ApiError && error.status === 400 && error.message.startsWith('Perfil:');
}

/**
 * The labels of the other fields in the API's messages (`domain/events.py`): a 400 "Campo
 * obrigatório: {label}" or "{label}: …" (a blank name for the API, a name too long, a date or
 * status it does not take). The screen checks the name and the date first, so they are rare.
 */
const API_FIELD_LABELS: readonly (readonly [string, EventField])[] = [
  ['Nome', 'name'],
  ['Data do exame', 'examDate'],
  ['Situação', 'status'],
];

/**
 * The field a refusal of the API is about, for the focus after it (§ 6.7): the profile for its
 * refusals (`isProfileRefusal`), or the field of a 400 about one of the others. `undefined` for
 * any other refusal (the 409 "Outra alteração está em andamento", the 409 of the closing with
 * exams in progress, the event gone, the system busy, no connection, a 403): the focus goes to
 * "Salvar" then, for a new try.
 */
export function refusedField(error: unknown): EventField | undefined {
  if (isProfileRefusal(error)) return 'profileId';
  if (!(error instanceof ApiError) || error.status !== 400) return undefined;
  const found = API_FIELD_LABELS.find(
    ([label]) =>
      error.message === `Campo obrigatório: ${label}` || error.message.startsWith(`${label}:`),
  );
  return found?.[1];
}

/** Python counts code points, not UTF-16 units: keep the same limit as the API. */
function lengthOf(text: string): number {
  return Array.from(text).length;
}

/**
 * Field errors in pt-BR, empty when the form can be sent. `checkDate`: only a new event
 * sends the date (on an edit it is read only). The profile is checked by the API alone (it
 * knows which ones exist and are ready).
 */
export function validateEventForm(
  values: EventFormValues,
  { checkDate }: { checkDate: boolean },
): EventFormErrors {
  const errors: EventFormErrors = {};
  const name = values.name.trim();
  if (!name) errors.name = 'Informe o nome.';
  else if (lengthOf(name) > MAX_EVENT_NAME_LENGTH) {
    errors.name = `Use no máximo ${String(MAX_EVENT_NAME_LENGTH)} caracteres.`;
  }
  if (checkDate) {
    if (!values.examDate) errors.examDate = 'Informe a data do exame.';
    else if (!parseIsoDate(values.examDate)) errors.examDate = 'Use uma data válida.';
  }
  return errors;
}

export function firstInvalidField(errors: EventFormErrors): EventField | undefined {
  return FIELD_ORDER.find((field) => errors[field]);
}
