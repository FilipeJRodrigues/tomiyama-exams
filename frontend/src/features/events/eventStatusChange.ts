/**
 * Texts of the "Encerrar" / "Reabrir" action of an event (§ 6.5, RN016), shared by the button
 * that opens the confirmation (events list, exam day) and by `ChangeEventStatusDialog`.
 *
 * The effects written here (attendance and marking blocked; no closing with exams in progress,
 * RN008a, #198, unless the attendances are removed with it, RN020, #211) are the API's rules;
 * the screen only tells them, the API applies them.
 */
import { ApiError } from '../../api/client';
import type { EventStatus, ExamEvent } from '../../api/types';
import { formatDate } from '../../lib/dates';

export interface StatusChangeTexts {
  /** Button label: "Encerrar" or "Reabrir". */
  action: string;
  /** Dialog title. */
  title: string;
  /** Title of the error inside the dialog (other than 403). */
  failure: string;
  /** Notice once the API saved it. */
  done: string;
}

const TEXTS: Record<EventStatus, StatusChangeTexts> = {
  CLOSED: {
    action: 'Encerrar',
    title: 'Encerrar evento',
    failure: 'Não foi possível encerrar',
    done: 'Evento encerrado.',
  },
  OPEN: {
    action: 'Reabrir',
    title: 'Reabrir evento',
    failure: 'Não foi possível reabrir',
    done: 'Evento reaberto.',
  },
};

/** The status the action moves the event to: an open event closes, a closed one reopens. */
export function nextStatus(status: EventStatus): EventStatus {
  return status === 'OPEN' ? 'CLOSED' : 'OPEN';
}

/** Texts of the change that takes an event to `target`. */
export function statusChangeTexts(target: EventStatus): StatusChangeTexts {
  return TEXTS[target];
}

/** Accessible name of the button: "Encerrar evento {nome}" or "Reabrir evento {nome}". */
export function statusChangeLabel(event: ExamEvent): string {
  return `${statusChangeTexts(nextStatus(event.status)).action} evento ${event.name}`;
}

/**
 * Visible text of a button that stands alone, with no row to say which event (exam day, next to
 * the event picker): "Encerrar evento" or "Reabrir evento". Its accessible name is
 * `statusChangeLabel`, which starts with this text and adds the name.
 */
export function statusChangeButtonText(status: EventStatus): string {
  return `${statusChangeTexts(nextStatus(status)).action} evento`;
}

/** The question of the confirmation, with the name and the date of the event. */
export function statusChangeQuestion(event: ExamEvent): string {
  const what = `o evento “${event.name}” (${formatDate(event.exam_date)})`;
  return nextStatus(event.status) === 'CLOSED'
    ? `Encerrar ${what}? A presença e a marcação dos itens ficam bloqueadas. O evento pode ser reaberto depois.`
    : `Reabrir ${what}? A presença e a marcação dos itens voltam a ser permitidas.`;
}

/** How the API's 409 for closing with exams in progress starts (the count comes after it). */
const CLOSING_REFUSAL_START = 'Não é possível encerrar o evento com exames em andamento.';

/**
 * Why an open event with exams in progress cannot be closed (RN008a, RN016, #198), in the words
 * of the API's 409: `inProgress` students must have their exam decided or their attendance
 * removed first.
 */
export function closingRefusal(inProgress: number): string {
  const who = inProgress === 1 ? '1 aluno' : `${String(inProgress)} alunos`;
  return `${CLOSING_REFUSAL_START} Decida ou remova a presença de ${who} primeiro.`;
}

/**
 * The API refused the closing because the event has exams in progress (the 409 of
 * `PUT /events/{id}`, `closingRefusal`). Not its other 409 ("Outra alteração está em andamento.
 * Tente de novo."), after which a new try may go.
 */
export function isClosingRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    error.message.startsWith(CLOSING_REFUSAL_START)
  );
}

/*
 * Closing with exams in progress, removing their attendances (§ 6.5, RN016, RN020, #211;
 * decision of 2026-12-02). The first step keeps the refusal above and offers "Encerrar mesmo
 * assim", which only leads to the second step: the list of the students whose attendance goes.
 */

/** Button of the first step that leads to the second one (nothing is sent yet). */
export const CLOSE_ANYWAY = 'Encerrar mesmo assim';

/** Title of the second step. */
export const CLOSE_REMOVING_TITLE = 'Encerrar evento e remover presenças';

/** What the second step says above its list. */
export const CLOSE_REMOVING_TEXT =
  'Estes alunos estão com o exame em andamento. Ao encerrar, a presença deles será removida e o andamento do exame será perdido.';

/** The second step read the list and no exam is in progress any more (decided or removed). */
export const NO_PENDING_ATTENDANCE = 'Nenhum aluno está mais com o exame em andamento.';

/** Title of the error when the second step cannot read its list. */
export const PENDING_LOAD_FAILURE = 'Não foi possível carregar os alunos com exame em andamento';

/**
 * How long the buttons of the second step ignore an activation after they appear (decision of
 * 2026-12-02): the second click of a double click, or a repeated Enter, on "Encerrar mesmo assim"
 * lands on the button that takes its place, and must neither close the dialog nor remove the
 * attendances before the examiner sees the list.
 */
export const SECOND_STEP_ACTIVATION_DELAY_MS = 500;

/**
 * Attendances the API removes in one closing (`POST /events/{id}/close`, one transaction). The
 * API refuses more with the message below; the window says it before sending.
 */
export const MAX_REMOVALS_ON_CLOSE = 33;

/** The 400 of the API for a list above `MAX_REMOVALS_ON_CLOSE`, in its words. */
export const TOO_MANY_REMOVALS = `Não é possível remover mais de ${String(MAX_REMOVALS_ON_CLOSE)} presenças ao encerrar o evento. Decida ou remova a presença de alguns alunos primeiro.`;

/**
 * "nenhuma marcação", "1 marcação", "N marcações". Unknown gives no text (only the name shows):
 * `null`, and also absent (`undefined`), as from an API of before #211 still answering while it
 * is deployed, which ignores `include=marked_count`.
 */
export function markCountLabel(count: number | null | undefined): string | null {
  if (count === null || count === undefined) return null;
  if (count === 0) return 'nenhuma marcação';
  if (count === 1) return '1 marcação';
  return `${String(count)} marcações`;
}

/** The destructive button: "Encerrar e remover 1 presença" / "… N presenças". */
export function closeRemovingLabel(count: number): string {
  return count === 1
    ? 'Encerrar e remover 1 presença'
    : `Encerrar e remover ${String(count)} presenças`;
}

/**
 * The notice once the API saved the change: "Evento encerrado." or "Evento reaberto.", and,
 * after a closing that removed attendances, "Evento encerrado. 1 presença removida." /
 * "… N presenças removidas.".
 */
export function statusChangeNotice(status: EventStatus, removedCount: number): string {
  const done = statusChangeTexts(status).done;
  if (removedCount <= 0) return done;
  const removed =
    removedCount === 1 ? '1 presença removida.' : `${String(removedCount)} presenças removidas.`;
  return `${done} ${removed}`;
}
