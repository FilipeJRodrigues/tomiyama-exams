/**
 * Exam day list (§ 6.3): which event is shown, how the students are filtered and which
 * action each row gets. Eligibility, age and next exam come from the API on the event
 * date (RN001–RN004, RN015); nothing here recalculates them.
 */
import type {
  EventStatus,
  ExamEvent,
  ExamInProgress,
  ExamView,
  StudentView,
} from '../../api/types';
import { matchesQuery } from '../../lib/text';
import { dateLabel } from '../students/studentText';

/** Query string key of the chosen event (`?evento={id}`), so a reload keeps it. */
export const EVENT_PARAM = 'evento';

/** The chosen event, or the most recent open one (`GET /events` is most recent first). */
export function selectEvent(events: readonly ExamEvent[], chosenId: string | null) {
  const chosen = chosenId ? events.find((event) => event.id === chosenId) : undefined;
  return chosen ?? events.find((event) => event.status === 'OPEN');
}

/** What the exam day shows for the event in the URL (§ 6.3). */
export interface EventChoice {
  /**
   * The event whose list is on the screen: the chosen one or, with none chosen, the most recent
   * open one. None while `missing`, or with no choice and no open event.
   */
  event: ExamEvent | undefined;
  /**
   * The chosen event is not in the list (deleted meanwhile, or a link to one that is gone): the
   * screen says so and waits for the examiner to pick one. It never moves to another event on
   * its own, where a confirmed attendance would create the exam (RN005).
   */
  missing: boolean;
}

/**
 * The event of the exam day for `chosenId` (the `?evento=` of the URL). `missingBefore` is the
 * `missing` of the previous choice: the screen takes a missing id out of the URL, and the
 * choice stays missing while the URL brings no event, so no default takes its place. An event
 * in the URL (the examiner picked one) ends it; a new screen (reload) starts without it.
 */
export function chooseEvent(
  events: readonly ExamEvent[],
  chosenId: string | null,
  missingBefore: boolean,
): EventChoice {
  const missing = chosenId ? !events.some((event) => event.id === chosenId) : missingBefore;
  return { event: missing ? undefined : selectEvent(events, chosenId), missing };
}

export interface RosterEntry {
  student: StudentView;
  /** The student's exam in the event, from the event's exams list. */
  exam: ExamView | undefined;
  /**
   * Attendance confirmed: the exam above or, while the exams list (eventually consistent) does
   * not bring it yet, the student's `exam_in_progress` in this very event (RN005).
   */
  present: boolean;
  /**
   * The exam in progress in another event that holds the student (RN005, #198): no attendance
   * here until the sensei decides it. `null` for a present student: the exam of this event
   * comes first.
   */
  heldElsewhere: ExamInProgress | null;
}

const NONE_REMOVED: ReadonlySet<string> = new Set();

/**
 * Students in the API order (alphabetical), each with its exam in the event `eventId` and the
 * exam in progress that holds them elsewhere (`exam_in_progress` of `GET /students`).
 * `removed`: ids of exams this session saw go away (RN020); an `exam_in_progress` that still
 * names one (a list read before the removal, or an eventually consistent one) holds nobody.
 */
export function buildRoster(
  students: readonly StudentView[],
  exams: readonly ExamView[],
  eventId: string,
  removed: ReadonlySet<string> = NONE_REMOVED,
): RosterEntry[] {
  const byStudent = new Map(exams.map((exam) => [exam.student_id, exam]));
  return students.map((student) => {
    const exam = byStudent.get(student.id);
    const marker = student.exam_in_progress ?? null;
    const inProgress = marker !== null && !removed.has(marker.exam_id) ? marker : null;
    const inProgressHere = inProgress !== null && inProgress.event_id === eventId;
    return {
      student,
      exam,
      present: exam !== undefined || inProgressHere,
      heldElsewhere: exam === undefined && !inProgressHere ? inProgress : null,
    };
  });
}

/**
 * The reloaded exams plus the ones this session created (from the 201 of
 * `POST /events/{id}/exams`) that the reload does not bring yet: the read right after the
 * write is eventually consistent and may come back without the new exam.
 */
export function mergeCreatedExams(
  fetched: readonly ExamView[],
  created: readonly ExamView[],
): ExamView[] {
  const known = new Set(fetched.map((exam) => exam.student_id));
  return [...fetched, ...created.filter((exam) => !known.has(exam.student_id))];
}

/**
 * The exams of the event on the screen: the reloaded ones plus the ones this session created
 * (`mergeCreatedExams`), without the ones this session saw go away (RN020: removed, or refused
 * with 404 "Exame não encontrado"). Exam ids are never reused (a new attendance creates another
 * id), so a removed id stays out for good: neither a reload that still brings it (eventually
 * consistent) nor the 201 kept by `mergeCreatedExams` brings the row back. The removed ones leave
 * before the merge, so a student confirmed again after the removal shows the new exam.
 */
export function visibleExams(
  fetched: readonly ExamView[],
  created: readonly ExamView[],
  removed: ReadonlySet<string>,
): ExamView[] {
  const kept = (exam: ExamView) => !removed.has(exam.id);
  return mergeCreatedExams(fetched.filter(kept), created.filter(kept));
}

export type RosterFilter = 'all' | 'eligible' | 'blocked' | 'present';

export const ROSTER_FILTERS: readonly RosterFilter[] = ['all', 'eligible', 'blocked', 'present'];

export const FILTER_LABELS: Record<RosterFilter, string> = {
  all: 'Todos',
  eligible: 'Elegíveis',
  blocked: 'Bloqueados',
  present: 'Presentes',
};

export function isRosterFilter(value: string): value is RosterFilter {
  return (ROSTER_FILTERS as readonly string[]).includes(value);
}

/**
 * Elegíveis and Bloqueados follow the API eligibility, and a student held by an exam in progress
 * in another event is blocked here (RN005); Presentes, the exams of the event.
 */
export function matchesFilter(entry: RosterEntry, filter: RosterFilter): boolean {
  const eligible = entry.student.eligibility.eligible && entry.heldElsewhere === null;
  switch (filter) {
    case 'all':
      return true;
    case 'eligible':
      return eligible;
    case 'blocked':
      return !eligible;
    case 'present':
      return entry.present;
  }
}

export function searchRoster(entries: readonly RosterEntry[], query: string): RosterEntry[] {
  return entries.filter((entry) => matchesQuery(entry.student.full_name, query));
}

export function countByFilter(entries: readonly RosterEntry[]): Record<RosterFilter, number> {
  const counts: Record<RosterFilter, number> = { all: 0, eligible: 0, blocked: 0, present: 0 };
  for (const entry of entries) {
    for (const filter of ROSTER_FILTERS) {
      if (matchesFilter(entry, filter)) counts[filter] += 1;
    }
  }
  return counts;
}

/** `openElsewhere`: "Abrir exame" of the exam in progress in another event (`heldElsewhere`). */
export type RosterAction = 'confirm' | 'open' | 'openElsewhere' | 'none';

/** The event of an exam in progress, as `GET /students` names it. */
export interface HeldEvent {
  id: string;
  name: string;
  /** `AAAA-MM-DD` */
  date: string;
}

/**
 * The event of the exam that holds the student, or `null` when the API no longer finds it
 * (`event_id`, `event_name` and `event_date` come `null` together).
 */
export function heldEvent(held: ExamInProgress): HeldEvent | null {
  const { event_id: id, event_name: name, event_date: date } = held;
  if (id === null || name === null || date === null) return null;
  return { id, name, date };
}

/**
 * RN005/RN016: "Abrir exame" for a present student, "Confirmar presença" for an eligible
 * one without exam, nothing for a blocked one. A closed event takes no new attendance, but
 * its exams still open (RN008a: the sensei decides the ones in progress, or an examiner removes
 * the attendance, RN020; § 6.4 read-only).
 * A student held by an exam in progress in another event never gets "Confirmar presença"
 * (the API refuses it, RN005): "Abrir exame" of that exam, open or closed event on the screen,
 * or nothing when the API no longer finds its event.
 */
export function rosterAction(entry: RosterEntry, event: Pick<ExamEvent, 'status'>): RosterAction {
  if (entry.present) return 'open';
  if (entry.heldElsewhere) return heldEvent(entry.heldElsewhere) ? 'openElsewhere' : 'none';
  if (event.status !== 'OPEN') return 'none';
  return entry.student.eligibility.eligible ? 'confirm' : 'none';
}

/**
 * RN020 (#199): "Remover presença" beside "Abrir exame" for a present student whose exam in this
 * event is in progress (a present student whose exam the list does not bring yet is in progress,
 * `exam_in_progress`), with the event open or closed: a closed event still takes the removal of an
 * exam held in progress there, without reopening it (#210, decision of 2026-12-02; RN008a, RN016).
 * Never for a decided exam (RN010) or a student held in another event (that exam is not this
 * event's). The API decides; the button only shows where the removal can work.
 */
export function canRemoveAttendance(entry: RosterEntry): boolean {
  if (!entry.present) return false;
  return (entry.exam?.status ?? 'IN_PROGRESS') === 'IN_PROGRESS';
}

/** The ids the screen knows of the student's exam in this event (list and `exam_in_progress`). */
export function knownExamIds(entry: RosterEntry, eventId: string): string[] {
  const ids = new Set<string>();
  if (entry.exam) ids.add(entry.exam.id);
  const marker = entry.student.exam_in_progress ?? null;
  if (marker !== null && marker.event_id === eventId) ids.add(marker.exam_id);
  return [...ids];
}

/**
 * The question of the confirmation (RN020): with the marks the sheet counted at the opening, or
 * without a number when that read failed (`null`). The API deletes every mark of the exam, also
 * one made after the read. In a closed event the attendance cannot be confirmed there again
 * (RN016), so the last sentence says the student is free for another event (#210).
 */
export function removeAttendanceQuestion(
  name: string,
  marks: number | null,
  eventStatus: EventStatus,
): string {
  let deleted: string;
  if (marks === null) deleted = 'O exame e as marcações feitas serão apagados.';
  else if (marks === 0) deleted = 'O exame será apagado.';
  else if (marks === 1) deleted = 'O exame e 1 marcação serão apagados.';
  else deleted = `O exame e as ${String(marks)} marcações serão apagados.`;
  const after =
    eventStatus === 'OPEN'
      ? 'O aluno volta a poder ter a presença confirmada.'
      : 'O aluno fica livre para ter a presença confirmada em outro evento.';
  return `Remover a presença de ${name}? ${deleted} ${after}`;
}

/**
 * The line of a student held elsewhere (#198): `Exame em andamento em Exame março/2026
 * (01/03/2026)`, or `… em outro evento` when the API no longer finds the event.
 */
export function heldElsewhereLabel(held: ExamInProgress): string {
  const event = heldEvent(held);
  if (!event) return 'Exame em andamento em outro evento';
  return `Exame em andamento em ${event.name} (${dateLabel(event.date)})`;
}
