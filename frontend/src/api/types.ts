/**
 * Types of the API payloads, mirroring the backend `to_dict()` (see `backend/README.md`).
 * Dates without time are `AAAA-MM-DD` strings; timestamps are ISO 8601 strings.
 */

export type IsoDate = string;
export type IsoDateTime = string;

export type BeltLevel = 'BASIC' | 'INTERMEDIATE';
export type ExamKind = 'STRIPE' | 'BELT';

/** `GET /belts` item. */
export interface Belt {
  id: string;
  name: string;
  kyu: number | null;
  sort_order: number;
  level: BeltLevel;
  min_age_years: number;
  min_months_previous: number;
  /** `#RRGGBB` */
  color_primary: string;
  color_secondary: string | null;
}

/**
 * Body of `PUT /belts/{id}` (RN015): every editable field, always. Belts are never created
 * or deleted through the API. The API checks the ranges, the `#RRGGBB` colors and that name
 * and order are unique (409).
 */
export type BeltInput = Omit<Belt, 'id'>;

/** Eligibility computed by the API on the reference date (never computed here). */
export interface Eligibility {
  eligible: boolean;
  kind: ExamKind | null;
  target_belt_id: string | null;
  target_belt_name: string | null;
  /** Blocking reasons in pt-BR; empty when eligible. */
  reasons: string[];
}

/** Student as stored. */
export interface Student {
  id: string;
  owner_id: string;
  full_name: string;
  birth_date: IsoDate;
  current_belt_id: string;
  current_belt_since: IsoDate;
  stripes: number;
  federation_id: string | null;
  active: boolean;
  created_at: IsoDateTime;
  updated_at: IsoDateTime | null;
}

/**
 * The exam in progress that holds a student (RN005, #198), in `GET /students`: its event's id,
 * current name and date. All three `null` when the API no longer finds the event (data deleted
 * by hand): the student is still held, and there is no event to link to.
 */
export interface ExamInProgress {
  exam_id: string;
  event_id: string | null;
  event_name: string | null;
  event_date: IsoDate | null;
}

/** `GET /students` item: the student plus the fields the API computes. */
export interface StudentView extends Student {
  current_belt_name: string | null;
  age: number;
  eligibility: Eligibility;
  /**
   * Only in `GET /students` (absent from `GET`, `POST` and `PUT /students/{id}`): `null`, or
   * the exam in progress in any event, the one of the exam day included (RN005). It goes back
   * to `null` once the sensei decides the exam.
   */
  exam_in_progress?: ExamInProgress | null;
}

/**
 * Body of `POST /students` and `PUT /students/{id}`. The form always sends every field:
 * resending the same belt, belt date and stripes is accepted after the first exam (RN013).
 */
export interface StudentInput {
  full_name: string;
  birth_date: IsoDate;
  current_belt_id: string;
  current_belt_since: IsoDate;
  stripes: number;
  federation_id: string | null;
  active: boolean;
}

export interface StudentFilters {
  active?: boolean;
  belt_id?: string;
  reference_date?: IsoDate;
}

export type EventStatus = 'OPEN' | 'CLOSED';
export type ExamStatus = 'IN_PROGRESS' | 'APPROVED' | 'FAILED';

/**
 * `GET /events` item, and the event of every answer that brings one (`GET`, `POST` and
 * `PUT /events/{id}`, the `event` of `POST /events/{id}/close` and of the exam sheet);
 * `exam_date` is the reference date of the eligibility (RN015).
 */
export interface ExamEvent {
  id: string;
  name: string;
  exam_date: IsoDate;
  status: EventStatus;
  created_at: IsoDateTime;
  updated_at: IsoDateTime;
  /**
   * The requirement profile of the event's exam sheets (§ 3.2.1, RN016, #144): their items, the
   * percentage and the marking. The API always sends it; absent counts as the main one, as the API
   * reads an event written before the profiles (`profileIdOf`).
   */
  profile_id?: string;
  /**
   * Read-only (RN016, § 6.5; #144, step 4d-1): whether the event has exams, exactly when the API
   * would refuse a change of its profile (409). Only informs: it may be old (an attendance
   * confirmed after the read), and the 409 still holds. Absent (an API from before step 4d-1)
   * counts as `false` (`eventHasExams`). Never sent in a body (the API ignores it there).
   */
  has_exams?: boolean;
}

/**
 * Body of `POST /events` (examiners, RN016); without `status` the API uses `OPEN`, without
 * `profile_id` the main profile.
 */
export interface EventCreateInput {
  name: string;
  exam_date: IsoDate;
  status?: EventStatus;
  /**
   * The requirement profile of the exam sheets (#144); absent (or blank): the main one. It must
   * exist (404) and be ready (409 while it copies or is being deleted).
   */
  profile_id?: string;
}

/**
 * Body of `PUT /events/{id}`: only `name`, `status` and `profile_id` change (a closed event may
 * be reopened). `exam_date` never changes after the creation, so it is not sent. All are
 * optional: without `status` (or with `null`) the API keeps the stored one (RN016, #212), and
 * without `name` (or with `null`) it keeps the stored name and does not write it (#221). The edit
 * form sends the name, and the status only when the examiner changes it; "Encerrar" /
 * "Reabrir" send only the status, so they do not undo another examiner's rename.
 */
export interface EventUpdateInput {
  name?: string;
  status?: EventStatus;
  /**
   * The requirement profile of the exam sheets (#144). Absent (or blank) keeps the stored one; the
   * same one is accepted even with exams, unchecked. Another one must exist (404) and be ready
   * (409), and the event must have no exams (409 "O perfil de requisitos do evento não pode ser
   * alterado depois que o evento tem exames", and nothing of the request is written).
   */
  profile_id?: string;
}

/** A student's exam in an event, as stored (unique per event and student). */
export interface Exam {
  id: string;
  event_id: string;
  student_id: string;
  /** Computed by the API on the event date when the attendance was confirmed. */
  target_belt_id: string;
  kind: ExamKind;
  status: ExamStatus;
  decided_by_id: string | null;
  decided_at: IsoDateTime | null;
  notes: string | null;
  created_by: string;
  created_at: IsoDateTime;
  /**
   * The student's graduation when the attendance was confirmed (`null` only for exams
   * confirmed before the API stored it).
   */
  source_belt_id: string | null;
  source_belt_since: IsoDate | null;
  source_stripes: number | null;
}

/**
 * `GET /events/{id}/exams` item and `POST /events/{id}/exams` answer: the exam plus the
 * student's name (`null` if the student no longer exists).
 */
export interface ExamView extends Exam {
  student_name: string | null;
}

/**
 * `GET /events/{id}/exams?include=marked_count` item (#211): the exam of the list plus the number
 * of its marks, read for the window "Encerrar evento e remover presenças" (§ 6.5).
 */
export interface ExamWithMarkCount extends ExamView {
  /**
   * Marks of an exam in progress (certas e erradas), the `summary.THEORY.marked` +
   * `summary.PRACTICE.marked` of its sheet; `null` for a decided exam. Absent from an API of
   * before #211 still answering during its deploy (it ignores `include`): unknown, as `null`.
   */
  marked_count?: number | null;
}

/** One attendance of `POST /events/{id}/close`: a student and the exam in progress shown. */
export interface AttendanceToRemove {
  student_id: string;
  /** The `id` of the exam in `GET /events/{id}/exams?include=marked_count`. */
  exam_id: string;
}

/**
 * Body of `POST /events/{id}/close` (RN016, RN020, #211): the exact list of the students whose
 * exam is in progress, as the window showed them (up to 33; empty when there is none).
 */
export interface CloseEventInput {
  remove_attendance_of: AttendanceToRemove[];
}

/** 200 of `POST /events/{id}/close`: the event, now closed, and the attendances removed. */
export interface CloseEventResult {
  event: ExamEvent;
  removed_count: number;
}

/**
 * `source` of a history entry: the student's graduation when the attendance was confirmed,
 * the one the decision checks.
 */
export interface StudentHistorySource {
  belt_id: string;
  /** The belt's current name; `null` when the belt no longer exists. */
  belt_name: string | null;
  belt_since: IsoDate;
  stripes: number;
}

/**
 * `GET /students/{id}/exams` item (RN018, examiners only): one exam of the student with the
 * current names of its event and belts. The API sends them from the most recent to the
 * oldest, and sends no percentage (those stay in the exam sheet).
 */
export interface StudentHistoryEntry {
  event_id: string;
  /** `null`, as `exam_date`, when the event no longer exists. */
  event_name: string | null;
  exam_date: IsoDate | null;
  target_belt_id: string;
  /** `null` when the belt no longer exists. */
  target_belt_name: string | null;
  kind: ExamKind;
  status: ExamStatus;
  /** `null` while `IN_PROGRESS`, as `decided_at` and `notes`. */
  decided_by_id: string | null;
  decided_at: IsoDateTime | null;
  notes: string | null;
  /** The attendance confirmation. */
  created_at: IsoDateTime;
  /** `null` for exams confirmed before the API stored it (dev only). */
  source: StudentHistorySource | null;
}

/**
 * `GET /students/{id}/exam-notices` item (RN019, guardians only): one open event in which the
 * student has the notice "Exame de faixas dia dd/mm/aaaa". The API decides when the notice
 * holds and sends the events from the nearest date to the farthest; only the least of the
 * event comes (RN016).
 */
export interface ExamNotice {
  event_id: string;
  event_name: string;
  /** The date of the event. */
  event_date: IsoDate;
  target_belt_id: string;
  /** `null` when the belt no longer exists. */
  target_belt_name: string | null;
  kind: ExamKind;
}

/** Body of `POST /events/{id}/exams` (attendance confirmation, RN005). */
export interface ConfirmAttendanceInput {
  student_id: string;
}

export type RequirementKind = 'THEORY' | 'PRACTICE';

/** Id of the main requirement profile (§ 3.2.1), fixed by the API. */
export const MAIN_PROFILE_ID = 'main';

/** An exam item of a belt (`GET /requirements` item). */
export interface Requirement {
  id: string;
  belt_id: string;
  kind: RequirementKind;
  category: string;
  description: string;
  expected_answer: string | null;
  sort_order: number;
  /**
   * The item's requirement profile (§ 3.2.1, #144); it never changes. The API always sends it;
   * an item without it counts as the main profile's, as the API reads an item written before
   * the profiles.
   */
  profile_id?: string;
}

/**
 * Body of `POST /requirements` and `PUT /requirements/{id}` (RN017). Without `sort_order`
 * the POST puts the item at the end of its belt; the form always sends it on the PUT.
 */
export interface RequirementInput {
  belt_id: string;
  kind: RequirementKind;
  category: string;
  description: string;
  /** Blank or `null`: no expected answer. */
  expected_answer: string | null;
  sort_order?: number;
  /**
   * Only on the POST: the profile of the new item (absent: the main one). The PUT leaves it out,
   * as the API accepts: the profile of an item never changes.
   */
  profile_id?: string;
}

/**
 * Filters of `GET /requirements`; without them the API sends every item of the main profile.
 * `profile_id` absent is the main profile.
 */
export interface RequirementFilters {
  belt_id?: string;
  kind?: RequirementKind;
  profile_id?: string;
}

/**
 * `COPYING` while the items are copied in the background, `READY` after it, `DELETING` from the
 * deletion request until the last item is gone (then the profile leaves the list).
 */
export type RequirementProfileStatus = 'READY' | 'COPYING' | 'DELETING';

/**
 * `GET /requirement-profiles` item and `GET /requirement-profiles/{id}` (§ 3.2.1, RN017, #144).
 * The main one has `id` `main`, `name` "Principal", `is_main` and `READY`, and the other fields
 * `null` (both `*_stalled` `false`).
 */
export interface RequirementProfile {
  id: string;
  name: string;
  is_main: boolean;
  status: RequirementProfileStatus;
  source_profile_id: string | null;
  /** `sub` of the examiner who created it. */
  created_by: string | null;
  created_at: IsoDateTime | null;
  /** Last sign of life of the copy. */
  copy_updated_at: IsoDateTime | null;
  /** Progress of the copy: items already in the profile, of the items of the source. */
  copied_items: number | null;
  total_items: number | null;
  /** Computed by the API: copying with no sign of life for 15 minutes or more. */
  copy_stalled: boolean;
  /** Last sign of life of the deletion; `null` out of `DELETING`. */
  delete_updated_at: IsoDateTime | null;
  /** Computed by the API: deleting with no sign of life for 15 minutes or more. */
  delete_stalled: boolean;
}

/**
 * Body of `POST /requirement-profiles` (§ 6.5, #144): the name (trimmed by the API, up to 60
 * characters, unique among the profiles without case and accents) and the profile to copy
 * (absent: the main one; it must be ready).
 */
export interface RequirementProfileCreateInput {
  name: string;
  source_profile_id?: string;
}

/**
 * Body of `PUT /requirement-profiles/{id}` (§ 6.5, #144): the new name (the same rules as the
 * creation; its own name in another case or accents is accepted). The main one is never renamed.
 */
export interface RequirementProfileRenameInput {
  name: string;
}

/**
 * The main profile as the API sends it (`backend/README.md`): fixed id and name, always ready,
 * never renamed nor deleted. The screen counts on it before the list of profiles comes.
 */
export const MAIN_PROFILE: Readonly<RequirementProfile> = {
  id: MAIN_PROFILE_ID,
  name: 'Principal',
  is_main: true,
  status: 'READY',
  source_profile_id: null,
  created_by: null,
  created_at: null,
  copy_updated_at: null,
  copied_items: null,
  total_items: null,
  copy_stalled: false,
  delete_updated_at: null,
  delete_stalled: false,
};

/** The mark of one item in one exam (RN006); an item without it is "não marcado". */
export interface ExamAnswer {
  requirement_id: string;
  correct: boolean;
  /** `sub` of the examiner who marked it. */
  marked_by: string;
  marked_at: IsoDateTime;
}

/** Item of the exam sheet: the requirement plus its mark (`null` when not marked). */
export interface ExamSheetItem extends Requirement {
  answer: ExamAnswer | null;
}

/**
 * RN007 score of one kind, always computed by the API: `percent` = correct ÷ items of the
 * kind × 100, one decimal; `null` when the belt has no item of the kind.
 */
export interface KindSummary {
  kind: RequirementKind;
  total: number;
  marked: number;
  correct: number;
  percent: number | null;
}

export type ExamSummary = Record<RequirementKind, KindSummary>;

/** Body of `PUT /events/{id}/exams/{student_id}/answers/{requirement_id}` (RN006). */
export interface MarkAnswerInput {
  /** `true` = certo, `false` = errado. */
  correct: boolean;
}

/**
 * 200 of the `PUT` (the saved mark) and of the `DELETE` (`answer` null) on an item: the
 * RN007 summary already counts this write.
 */
export interface AnswerResult {
  answer: ExamAnswer | null;
  summary: ExamSummary;
}

/** The few student fields the exam sheet carries. */
export interface ExamSheetStudent {
  id: string;
  full_name: string;
  birth_date: IsoDate;
}

/** `GET /events/{id}/exams/{student_id}`: everything the exam screen (§ 6.4) shows. */
export interface ExamSheet {
  exam: ExamView;
  event: ExamEvent;
  /** `null` when the student no longer exists (RN018 keeps the exam). */
  student: ExamSheetStudent | null;
  target_belt: Belt | null;
  /** Every item of the target belt, in sheet order (`sort_order`). */
  items: ExamSheetItem[];
  summary: ExamSummary;
}

/** `GET /examiners` item: active members of the `admin` group, by name. */
export interface Examiner {
  id: string;
  email: string;
  name: string | null;
}

/** Error body returned by the backend and by API Gateway. */
export interface ApiErrorBody {
  message?: string;
}

/**
 * The sensei chosen in the academy settings. `active` is `false` when the account was
 * disabled or left the `admin` group; in the second case (or when deleted) `email` and
 * `name` are `null`.
 */
export interface SettingsSensei {
  id: string;
  email: string | null;
  name: string | null;
  active: boolean;
}

/** `GET /settings`: the single academy settings record (every field `null` before the first save). */
export interface AcademySettings {
  academy_name: string | null;
  sensei_user_id: string | null;
  certificate_city: string | null;
  created_at: IsoDateTime | null;
  updated_at: IsoDateTime | null;
  /** `null` without a sensei. */
  sensei: SettingsSensei | null;
}

/**
 * Body of `PUT /settings` (§ 3.7): replaces the three fields; an optional one blank or `null`
 * becomes `null`. Only the admin master may send a sensei other than the stored one (403);
 * the other examiners resend the stored one (or `null` when there is none).
 */
export interface AcademySettingsInput {
  academy_name: string;
  /** `sub` of the sensei (the `id` of `GET /examiners`); `null` removes the sensei. */
  sensei_user_id: string | null;
  certificate_city: string | null;
}

/** The two logo spaces of the academy (§ 6.6): `primary` and `secondary`. */
export type LogoSlot = 'primary' | 'secondary';

/** Image types accepted by the API (RN012), read from the file's bytes. */
export type ImageContentType = 'image/png' | 'image/jpeg';

/** 200 of `PUT /settings/logos/{slot}`: the metadata of the stored logo (never the file). */
export interface LogoMeta {
  slot: LogoSlot;
  content_type: ImageContentType;
  /** Size of the file in bytes. */
  size: number;
  updated_at: IsoDateTime;
  /** `sub` of who sent it. */
  updated_by: string;
}

/**
 * 200 of `GET /settings/logos/{slot}`: the metadata and a pre-signed S3 URL, valid for
 * `expires_in` seconds (300), only for `<img src>`. A slot without a logo answers 404.
 */
export interface LogoView extends LogoMeta {
  url: string;
  expires_in: number;
}

/** Body of `PUT /settings/logos/{slot}`: the file in standard base64, without the data-URL prefix. */
export interface LogoUploadInput {
  content_type: ImageContentType;
  data: string;
}

export type DecisionResult = 'APPROVED' | 'FAILED';

/** Body of `POST /events/{id}/exams/{student_id}/decision` (RN008). */
export interface DecisionInput {
  result: DecisionResult;
  /** Optional note, up to 500 characters; blank means none. */
  notes: string | null;
}

/**
 * 200 of the decision: the decided exam and, on approval, the student with the new
 * graduation (RN009; `null` on failure).
 */
export interface DecisionOutcome {
  exam: ExamView;
  student: Student | null;
}
