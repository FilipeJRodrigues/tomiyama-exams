import {
  hashKey,
  skipToken,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type FetchStatus,
  type MutationStatus,
  type QueryClient,
} from '@tanstack/react-query';
import { useState } from 'react';

import { ApiError, NETWORK_ERROR_STATUS, type ApiClient } from './client';
import { useApi } from './context';
import { settleProfileRead } from './readyProfiles';
import {
  COPY_END_SECOND_READ_MS,
  CREATED_PROFILE_RETRIES,
  CREATED_PROFILE_RETRY_MS,
  deletionOf,
  isRecentlyCreated,
  keepRecentlyCreated,
  needsSecondRead,
  placeRenamed,
  profileClock,
  recordCopyEnd,
  recordCreatedProfile,
  recordDeletion,
  recordListRead,
  recordRenamedProfile,
  recordResumedCopy,
  settleDeletedProfile,
  settleRenamedProfile,
  settleResumedCopy,
  waitBeforeProfileRead,
  withProfile,
  withProfileUpdate,
} from './recentProfiles';
import {
  compareEvents,
  eventHasExams,
  overlayRecentEventWrites,
  recordEventExamsChange,
  recordEventWrite,
} from './recentEventWrites';
import {
  compareRequirements,
  overlayRecentWrites,
  profileIdOf,
  recordRequirementWrite,
} from './recentRequirementWrites';
import type {
  AcademySettings,
  AcademySettingsInput,
  AnswerResult,
  Belt,
  BeltInput,
  CloseEventInput,
  CloseEventResult,
  ConfirmAttendanceInput,
  DecisionInput,
  DecisionOutcome,
  EventCreateInput,
  EventUpdateInput,
  ExamEvent,
  ExamNotice,
  ExamSheet,
  ExamView,
  ExamWithMarkCount,
  Examiner,
  LogoMeta,
  LogoSlot,
  LogoUploadInput,
  LogoView,
  MarkAnswerInput,
  Requirement,
  RequirementFilters,
  RequirementInput,
  RequirementProfile,
  RequirementProfileCreateInput,
  RequirementProfileRenameInput,
  StudentFilters,
  StudentHistoryEntry,
  StudentInput,
  StudentView,
} from './types';
import { MAIN_PROFILE_ID } from './types';

export const queryKeys = {
  belts: ['belts'] as const,
  /** Prefix of every students list (any filter), for invalidation. */
  allStudents: ['students'] as const,
  students: (filters: StudentFilters = {}) => ['students', filters] as const,
  student: (id: string) => ['student', id] as const,
  /**
   * Under `student(id)`: reloading the student (after the decision, RN009, or a belt edit)
   * also reloads the history, and forgetting a deleted student forgets it too.
   */
  studentExams: (id: string) => ['student', id, 'exams'] as const,
  /**
   * Under `student(id)`, as the history: forgetting a deleted student forgets the notices too.
   * Saving the student reloads them (`useUpdateStudent`).
   */
  studentExamNotices: (id: string) => ['student', id, 'exam-notices'] as const,
  /** Prefix of every student detail, for invalidation. */
  anyStudent: ['student'] as const,
  events: ['events'] as const,
  eventExams: (eventId: string) => ['events', eventId, 'exams'] as const,
  /** Under `eventExams`: reloading the event's exams also reloads the open exam sheet. */
  examSheet: (eventId: string, studentId: string) =>
    ['events', eventId, 'exams', studentId] as const,
  /**
   * `GET /events/{id}/exams?include=marked_count` (#211), the list of the closing with removals.
   * Its own key, not under `events`: its answer has `marked_count`, which the list of the exam
   * day does not; and no reload of the events (or of the event's exams) reaches it while the
   * window shows it. The closing reloads it itself.
   */
  eventExamsWithMarks: (eventId: string) => ['eventExamsWithMarks', eventId] as const,
  examiners: ['examiners'] as const,
  settings: ['settings'] as const,
  /**
   * Not under `settings`: reloading or cancelling the settings (their save, the decision)
   * must not cancel a logo read on its way.
   */
  logo: (slot: LogoSlot) => ['logos', slot] as const,
  /**
   * The slot's mark "the logo may have changed" (`useLogoChange`). Not under `logos`, so
   * reloading or cancelling the slot's read never touches it.
   */
  logoChange: (slot: LogoSlot) => ['logoChange', slot] as const,
  /** Prefix of every requirements list (any filter), for invalidation. */
  allRequirements: ['requirements'] as const,
  /** One key per filter, the profile included: each profile has its own lists (#144). */
  requirements: (filters: RequirementFilters = {}) => ['requirements', filters] as const,
  /** `GET /requirement-profiles`: every profile, the main one first (#144). */
  requirementProfiles: ['requirementProfiles'] as const,
  /**
   * `GET /requirement-profiles/{id}`, the reread of a profile while it copies. Not under
   * `requirementProfiles`: reloading the list does not reread each profile.
   */
  requirementProfile: (id: string) => ['requirementProfile', id] as const,
};

export const mutationKeys = {
  /**
   * Prefix of a logo slot's writes, sends and removals (`useLogoWrites`): a write outlives the
   * slot panel that started it, and the panel opened next sees it on its way.
   */
  logoWrite: (slot: LogoSlot) => ['logoWrite', slot] as const,
  logoUpload: (slot: LogoSlot) => ['logoWrite', slot, 'upload'] as const,
  logoRemove: (slot: LogoSlot) => ['logoWrite', slot, 'remove'] as const,
};

/** Whether a query key is a student's exam notices (`studentExamNotices`). */
export function isExamNoticesKey(key: readonly unknown[]): boolean {
  return key.length === 3 && key[0] === 'student' && key[2] === 'exam-notices';
}

/** Whether a query key is an exam sheet (`examSheet`): `['events', id, 'exams', studentId]`. */
export function isExamSheetKey(key: readonly unknown[]): boolean {
  return key.length === 4 && key[0] === 'events' && key[2] === 'exams';
}

export function listBelts(api: ApiClient): Promise<Belt[]> {
  return api.get<Belt[]>('/belts');
}

/** `PUT /belts/{id}` (examiners, RN015). */
export function updateBelt(api: ApiClient, id: string, input: BeltInput): Promise<Belt> {
  return api.put<Belt>(`/belts/${encodeURIComponent(id)}`, input);
}

export function listStudents(api: ApiClient, filters: StudentFilters = {}): Promise<StudentView[]> {
  return api.get<StudentView[]>('/students', {
    active: filters.active,
    belt_id: filters.belt_id,
    reference_date: filters.reference_date,
  });
}

function studentPath(id: string): string {
  return `/students/${encodeURIComponent(id)}`;
}

export function getStudent(api: ApiClient, id: string): Promise<StudentView> {
  return api.get<StudentView>(studentPath(id));
}

export function createStudent(api: ApiClient, input: StudentInput): Promise<StudentView> {
  return api.post<StudentView>('/students', input);
}

export function updateStudent(
  api: ApiClient,
  id: string,
  input: StudentInput,
): Promise<StudentView> {
  return api.put<StudentView>(studentPath(id), input);
}

export function deleteStudent(api: ApiClient, id: string): Promise<void> {
  return api.delete(studentPath(id));
}

/** `GET /students/{id}/exams` (RN018): every exam of the student, most recent first. */
export function listStudentExams(api: ApiClient, id: string): Promise<StudentHistoryEntry[]> {
  return api.get<StudentHistoryEntry[]>(`${studentPath(id)}/exams`);
}

/**
 * `GET /students/{id}/exam-notices` (RN019): the exam notices of a guardian's student, nearest
 * event first.
 */
export function listStudentExamNotices(api: ApiClient, id: string): Promise<ExamNotice[]> {
  return api.get<ExamNotice[]>(`${studentPath(id)}/exam-notices`);
}

export function listEvents(api: ApiClient): Promise<ExamEvent[]> {
  return api.get<ExamEvent[]>('/events');
}

function eventPath(id: string): string {
  return `/events/${encodeURIComponent(id)}`;
}

/**
 * `POST /events` (examiners, RN016). The input goes as it is: `profile_id` only when it has one
 * (#144; absent, the API uses the main profile).
 */
export function createEvent(api: ApiClient, input: EventCreateInput): Promise<ExamEvent> {
  return api.post<ExamEvent>('/events', input);
}

/**
 * `PUT /events/{id}`: name, status and profile; without `status` the API keeps the stored one
 * (RN016), without `name` the stored name (#221) and without `profile_id` the stored profile
 * (#144). The input goes as it is, so a field it does not have is not sent.
 */
export function updateEvent(
  api: ApiClient,
  id: string,
  input: EventUpdateInput,
): Promise<ExamEvent> {
  return api.put<ExamEvent>(eventPath(id), input);
}

/** `DELETE /events/{id}`; 409 when the event has exams (RN016). */
export function deleteEvent(api: ApiClient, id: string): Promise<void> {
  return api.delete(eventPath(id));
}

function eventExamsPath(eventId: string): string {
  return `/events/${encodeURIComponent(eventId)}/exams`;
}

export function listEventExams(api: ApiClient, eventId: string): Promise<ExamView[]> {
  return api.get<ExamView[]>(eventExamsPath(eventId));
}

/**
 * `GET /events/{id}/exams?include=marked_count` (#211): the same list, by student name, with the
 * number of marks of each exam in progress (`null` in the decided ones), read consistently.
 */
export function listEventExamsWithMarks(
  api: ApiClient,
  eventId: string,
): Promise<ExamWithMarkCount[]> {
  return api.get<ExamWithMarkCount[]>(eventExamsPath(eventId), { include: 'marked_count' });
}

/**
 * `POST /events/{id}/close` (RN016, RN020, #211): closes the open event removing, in the same
 * write, the attendance of each student of the list (all or nothing).
 */
export function closeEventRemoving(
  api: ApiClient,
  id: string,
  input: CloseEventInput,
): Promise<CloseEventResult> {
  return api.post<CloseEventResult>(`${eventPath(id)}/close`, input);
}

export function confirmAttendance(
  api: ApiClient,
  eventId: string,
  studentId: string,
): Promise<ExamView> {
  const body: ConfirmAttendanceInput = { student_id: studentId };
  return api.post<ExamView>(eventExamsPath(eventId), body);
}

function eventExamPath(eventId: string, studentId: string): string {
  return `${eventExamsPath(eventId)}/${encodeURIComponent(studentId)}`;
}

export function getExamSheet(
  api: ApiClient,
  eventId: string,
  studentId: string,
): Promise<ExamSheet> {
  return api.get<ExamSheet>(eventExamPath(eventId, studentId));
}

/**
 * `DELETE /events/{id}/exams/{student_id}` (RN020): undoes an attendance confirmed by mistake.
 * The exam and its marks are deleted and the student is free again; 204 with no body.
 */
export function removeAttendance(
  api: ApiClient,
  eventId: string,
  studentId: string,
): Promise<void> {
  return api.delete(eventExamPath(eventId, studentId));
}

function answerPath(eventId: string, studentId: string, requirementId: string): string {
  return `${eventExamsPath(eventId)}/${encodeURIComponent(studentId)}/answers/${encodeURIComponent(requirementId)}`;
}

/** `PUT …/answers/{requirement_id}`: mark the item certo or errado, replacing any mark (RN006). */
export function markAnswer(
  api: ApiClient,
  eventId: string,
  studentId: string,
  requirementId: string,
  correct: boolean,
): Promise<AnswerResult> {
  const body: MarkAnswerInput = { correct };
  return api.put<AnswerResult>(answerPath(eventId, studentId, requirementId), body);
}

/** `DELETE …/answers/{requirement_id}`: back to "não marcado" (also 200 when it was not). */
export function unmarkAnswer(
  api: ApiClient,
  eventId: string,
  studentId: string,
  requirementId: string,
): Promise<AnswerResult> {
  return api.delete<AnswerResult>(answerPath(eventId, studentId, requirementId));
}

/** `POST …/decision`: the sensei approves or fails the exam (RN008, RN009, RN010). */
export function decideExam(
  api: ApiClient,
  eventId: string,
  studentId: string,
  input: DecisionInput,
): Promise<DecisionOutcome> {
  return api.post<DecisionOutcome>(
    `${eventExamsPath(eventId)}/${encodeURIComponent(studentId)}/decision`,
    input,
  );
}

export function listRequirements(
  api: ApiClient,
  filters: RequirementFilters = {},
): Promise<Requirement[]> {
  return api.get<Requirement[]>('/requirements', {
    // Always named, the main one included (#144).
    profile_id: profileIdOf(filters),
    belt_id: filters.belt_id,
    kind: filters.kind,
  });
}

/** `GET /requirement-profiles` (examiners, #144): the main profile first, then by name. */
export function listRequirementProfiles(api: ApiClient): Promise<RequirementProfile[]> {
  return api.get<RequirementProfile[]>('/requirement-profiles');
}

/** `GET /requirement-profiles/{id}`; 404 "Perfil de requisitos não encontrado". */
export function getRequirementProfile(api: ApiClient, id: string): Promise<RequirementProfile> {
  return api.get<RequirementProfile>(`/requirement-profiles/${encodeURIComponent(id)}`);
}

/**
 * `POST /requirement-profiles` (examiners, § 6.5, #144): 202 with the new profile `COPYING` (its
 * items are copied in the background). 400 of the fields, 404 or 409 of the source, 409 of the
 * limit of 3 profiles and of a name already used.
 */
export function createRequirementProfile(
  api: ApiClient,
  input: RequirementProfileCreateInput,
): Promise<RequirementProfile> {
  return api.post<RequirementProfile>('/requirement-profiles', input);
}

/**
 * `PUT /requirement-profiles/{id}` (examiners, § 6.5, #144): renames a profile other than the main
 * one, also while it copies; 200 with the profile under its new name (the same name answers 200
 * and writes nothing). 404 of the profile; 403 for the main one (the master too); 400 of the
 * name; 409 while it is being deleted, of a name another profile has, and of profiles being
 * changed by another person; 503 when the system is busy.
 */
export function renameRequirementProfile(
  api: ApiClient,
  id: string,
  input: RequirementProfileRenameInput,
): Promise<RequirementProfile> {
  return api.put<RequirementProfile>(`/requirement-profiles/${encodeURIComponent(id)}`, input);
}

/**
 * `POST /requirement-profiles/{id}/copy`, no body (examiners, #144): resumes a stalled copy, 202
 * with the profile and its new sign of life. 404 of the profile; 409 when it is being deleted,
 * when its copy already ended or still shows signs of life; 503 when the copy could not start.
 */
export function resumeRequirementProfileCopy(
  api: ApiClient,
  id: string,
): Promise<RequirementProfile> {
  return api.post<RequirementProfile>(
    `/requirement-profiles/${encodeURIComponent(id)}/copy`,
    undefined,
  );
}

/**
 * `DELETE /requirement-profiles/{id}`, no body (examiners, § 6.5, #144): 202 with the profile in
 * `DELETING` (its items are deleted in the background; once they are gone, the profile leaves the
 * list and its `GET` answers 404). With the start of the deletion failed, the 202 comes with
 * `delete_stalled`. Again on a profile being deleted: 202 with it as it is, or, stalled, the
 * deletion resumed (503 if it could not start). Refusals, in order: 403 for the main one (the
 * master too); 404 of the profile; 409 of its copy going on, of a copy made from it and of an
 * event that uses it (RN017); also 409 of the profiles being changed by another person and 503.
 */
export function deleteRequirementProfile(api: ApiClient, id: string): Promise<RequirementProfile> {
  return api.delete<RequirementProfile>(`/requirement-profiles/${encodeURIComponent(id)}`);
}

function requirementPath(id: string): string {
  return `/requirements/${encodeURIComponent(id)}`;
}

/** `POST /requirements` (examiners, RN017). */
export function createRequirement(api: ApiClient, input: RequirementInput): Promise<Requirement> {
  return api.post<Requirement>('/requirements', input);
}

/** `PUT /requirements/{id}` with the same fields as the POST (RN017). */
export function updateRequirement(
  api: ApiClient,
  id: string,
  input: RequirementInput,
): Promise<Requirement> {
  return api.put<Requirement>(requirementPath(id), input);
}

/** `DELETE /requirements/{id}`; 409 when an exam has an answer for the item. */
export function deleteRequirement(api: ApiClient, id: string): Promise<void> {
  return api.delete(requirementPath(id));
}

export function getSettings(api: ApiClient): Promise<AcademySettings> {
  return api.get<AcademySettings>('/settings');
}

/** `PUT /settings` (examiners; only the admin master changes the sensei). */
export function updateSettings(
  api: ApiClient,
  input: AcademySettingsInput,
): Promise<AcademySettings> {
  return api.put<AcademySettings>('/settings', input);
}

/**
 * `GET /settings/logos/{slot}` (RN012): the logo with its pre-signed URL, or `null` when the
 * slot is empty (404 "Logo não encontrado" is the empty slot, not an error of the screen).
 */
export async function getLogo(api: ApiClient, slot: LogoSlot): Promise<LogoView | null> {
  try {
    return await api.get<LogoView>(`/settings/logos/${slot}`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** `PUT /settings/logos/{slot}`: sends or replaces the logo; answers its metadata. */
export function uploadLogo(
  api: ApiClient,
  slot: LogoSlot,
  input: LogoUploadInput,
): Promise<LogoMeta> {
  return api.put<LogoMeta>(`/settings/logos/${slot}`, input);
}

/** `DELETE /settings/logos/{slot}`: 204, also when the slot had no logo. */
export function deleteLogo(api: ApiClient, slot: LogoSlot): Promise<void> {
  return api.delete(`/settings/logos/${slot}`);
}

export function listExaminers(api: ApiClient): Promise<Examiner[]> {
  return api.get<Examiner[]>('/examiners');
}

/** 409 message of a repeated confirmation (RN005), also when another examiner was first. */
export const MSG_ALREADY_CONFIRMED = 'Presença já confirmada neste evento';

/** The attendance was already confirmed: the screen only has to reload the exams. */
export function isAlreadyConfirmed(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.message === MSG_ALREADY_CONFIRMED
  );
}

/** `GET /belts`, in graduation order. */
export function useBelts() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.belts, queryFn: () => listBelts(api) });
}

export interface UpdateBeltVariables {
  id: string;
  input: BeltInput;
}

/**
 * `PUT /belts/{id}` (§ 6.5, RN015). The saved belt goes straight into the cached list, in
 * graduation order, and then the list reloads. The students reload too: their belt name
 * (and the detail's) comes from the belts. A 404 or 409 (belt gone, name or order taken meanwhile) reloads the
 * list, so the screen catches up with the API.
 */
export function useUpdateBelt() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: UpdateBeltVariables) => updateBelt(api, id, input),
    onSuccess: (saved) => {
      queryClient.setQueryData<Belt[]>(
        queryKeys.belts,
        (current) =>
          current &&
          current
            .map((belt) => (belt.id === saved.id ? saved : belt))
            .sort((a, b) => a.sort_order - b.sort_order),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.belts });
      void queryClient.invalidateQueries({ queryKey: queryKeys.allStudents });
      void queryClient.invalidateQueries({ queryKey: queryKeys.anyStudent });
    },
    onError: (error) => {
      if (!(error instanceof ApiError) || ![404, 409].includes(error.status)) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.belts });
    },
  });
}

/** `GET /students` with the API-computed age and eligibility. */
export function useStudents(filters: StudentFilters = {}) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.students(filters),
    queryFn: () => listStudents(api, filters),
  });
}

/** `GET /students/{id}`; 404 when the student is missing or belongs to someone else. */
export function useStudent(id: string) {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.student(id), queryFn: () => getStudent(api, id) });
}

/**
 * `GET /students/{id}/exams` (RN018): the student's exam history, in the API order. Only for
 * examiners (a guardian gets 403): mount it only where the profile is an examiner, so a
 * guardian never asks. The exams come from an eventually consistent index: one confirmed or
 * decided less than a second ago may still be missing or in its previous state.
 */
export function useStudentExams(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.studentExams(id),
    queryFn: () => listStudentExams(api, id),
  });
}

/**
 * `GET /students/{id}/exam-notices` (RN019): the student's exam notices, in the API order. Only
 * for guardians (any examiner gets 403, the master and the sensei too): mount it only where the
 * profile is a guardian, so an examiner never asks. The API reads events and exams eventually
 * consistent: a change of less than a second ago may still be missing.
 *
 * Asked together with the student, as the history is, so the notices are there when the form
 * shows and do not push it down afterwards. A student that answers 404 is asked for once too:
 * the route answers the same 404, which is not tried again (`shouldRetry`), and the page that
 * leaves for "não encontrado" cancels the retries of any other failure. A query in error is
 * read again by each new mount, so the page keeps the area unmounted while the student that
 * failed is read again (window focus), until the student comes.
 */
export function useStudentExamNotices(id: string) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.studentExamNotices(id),
    queryFn: () => listStudentExamNotices(api, id),
  });
}

/** `POST /students`; the owner is the signed-in user (set by the API). */
export function useCreateStudent() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: StudentInput) => createStudent(api, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.allStudents });
    },
  });
}

/**
 * `PUT /students/{id}` with every field of the form. The exam notices of the student reload
 * (RN019): the birth date, the graduation and "ativo" decide them. Only a guardian has them in
 * the cache, so nothing is asked for an examiner.
 */
export function useUpdateStudent(id: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: StudentInput) => updateStudent(api, id, input),
    onSuccess: (student) => {
      queryClient.setQueryData(queryKeys.student(id), student);
      void queryClient.invalidateQueries({ queryKey: queryKeys.allStudents });
      void queryClient.invalidateQueries({ queryKey: queryKeys.studentExamNotices(id) });
    },
  });
}

/**
 * `DELETE /students/{id}`; 409 when the student has exams (RN018).
 *
 * The detail stays in the cache while its page is on screen (removing it there makes the
 * page ask the API again); call `forgetStudent` once the page has left.
 */
export function useDeleteStudent(id: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => deleteStudent(api, id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.allStudents });
    },
  });
}

/** Drop a deleted student's detail from the cache, with its history and its exam notices. */
export function useForgetStudent() {
  const queryClient = useQueryClient();
  return (id: string) => {
    queryClient.removeQueries({ queryKey: queryKeys.student(id) });
  };
}

/**
 * `GET /events`, from the most recent to the oldest (examiners only). The answer goes through
 * the recent writes before reaching the cache: the API reads the list with a `Scan` that is
 * eventually consistent, and a late answer never undoes a write it has confirmed (see
 * `recentEventWrites`).
 */
export function useEvents() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.events,
    queryFn: async () => overlayRecentEventWrites(queryClient, await listEvents(api)),
  });
}

/** `GET /events/{id}/exams`: the event's exams, by student name. */
export function useEventExams(eventId: string) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.eventExams(eventId),
    queryFn: () => listEventExams(api, eventId),
  });
}

/** What the closing confirmation knows of an event's exams in progress (#198). */
export type InProgressCount =
  { state: 'loading' } | { state: 'failed' } | { state: 'ready'; count: number };

/**
 * The exams in progress of an event, read for the closing confirmation (RN008a, RN016, #198):
 * `GET /events/{id}/exams` goes to the API whenever the caller mounts, and the cached list
 * (maybe old: the exam day keeps one) never stands in for that answer (`isFetchedAfterMount`).
 * `failed`: the read failed after its retries; the confirmation goes on as before, and the API
 * refuses the closing (409) if it must. Mount it once per opening of the confirmation.
 *
 * Counted once per mount: the first answer stays, and later reads of the same list (the exam
 * day's, the window getting the focus back) do not change it. The confirmation never changes
 * under the examiner, nor takes away the button that has the focus (§ 6.7); if the situation
 * changed meanwhile, the API refuses the closing. This read itself does not reload on focus or
 * reconnection; the exam day's list still does, and shares the cache.
 */
export function useEventInProgressCount(eventId: string): InProgressCount {
  const api = useApi();
  const query = useQuery({
    queryKey: queryKeys.eventExams(eventId),
    queryFn: () => listEventExams(api, eventId),
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [counted, setCounted] = useState<{ eventId: string; result: InProgressCount } | null>(null);
  if (counted?.eventId === eventId) return counted.result;
  if (!query.isFetchedAfterMount) return { state: 'loading' };
  const result: InProgressCount =
    query.isError || query.data === undefined
      ? { state: 'failed' }
      : {
          state: 'ready',
          count: query.data.filter((exam) => exam.status === 'IN_PROGRESS').length,
        };
  setCounted({ eventId, result });
  return result;
}

/** What the closing with removals knows of the exams in progress of the event (#211). */
export type PendingAttendances =
  | { state: 'loading' }
  /** The read failed after its retries: the window offers "Tentar de novo". */
  | { state: 'failed'; error: unknown }
  /** The exams in progress, in the API order (by student name); maybe none. */
  | { state: 'ready'; exams: readonly ExamWithMarkCount[] };

export interface PendingAttendancesRead {
  list: PendingAttendances;
  /** The read on its way (`fetching` also during "Tentar de novo"), for `useRetryFocus`. */
  fetchStatus: FetchStatus;
  /** "Tentar de novo" after a failed read. */
  retry: () => void;
}

const NO_RETRY = () => undefined;

/**
 * The exams in progress of an event with their marks, read for the window "Encerrar evento e
 * remover presenças" (§ 6.5, RN016, RN020, #211): `GET /events/{id}/exams?include=marked_count`
 * goes to the API whenever the caller mounts (the second step of the window), and a cached
 * answer never stands in for it (`isFetchedAfterMount`). Mount it once per entry in the step.
 *
 * The first answer that works stays, and the read stops there (`enabled` turns false): the list
 * on the screen is the list the `POST` sends, and it never changes under the examiner (no reload
 * on focus or reconnection). If the situation changed meanwhile, the API refuses the closing
 * ("A lista de alunos com exame em andamento mudou…"). A failed read waits for "Tentar de novo"
 * (`retry`). A 404 "Evento não encontrado" (the event deleted after the first step) is final: the
 * event is recorded as gone, so it leaves the events list and a late read does not bring it back,
 * and its exams reload (as the 404 of the closing itself, `useCloseEventRemoving`); the window
 * shows the API's message and only "Fechar".
 */
export function usePendingAttendances(eventId: string): PendingAttendancesRead {
  const api = useApi();
  const queryClient = useQueryClient();
  const key = hashKey(queryKeys.eventExamsWithMarks(eventId));
  const [read, setRead] = useState<{
    key: string;
    exams: readonly ExamWithMarkCount[];
  } | null>(null);
  const done = read?.key === key;
  const query = useQuery({
    queryKey: queryKeys.eventExamsWithMarks(eventId),
    queryFn: async () => {
      try {
        return await listEventExamsWithMarks(api, eventId);
      } catch (error) {
        // Once per failed read (a 4xx is not retried), also when the window closed meanwhile.
        // Never this query's own key: invalidating it here would cancel this read and start
        // another one.
        if (isEventNotFound(error)) {
          applyConfirmedEventWrite(queryClient, eventId, null);
          void queryClient.invalidateQueries({ queryKey: queryKeys.eventExams(eventId) });
        }
        throw error;
      }
    },
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    enabled: !done,
  });
  if (done) {
    return { list: { state: 'ready', exams: read.exams }, fetchStatus: 'idle', retry: NO_RETRY };
  }
  const retry = () => {
    void query.refetch();
  };
  if (!query.isFetchedAfterMount) {
    return { list: { state: 'loading' }, fetchStatus: query.fetchStatus, retry };
  }
  if (query.isError || query.data === undefined) {
    return {
      list: { state: 'failed', error: query.error },
      fetchStatus: query.fetchStatus,
      retry,
    };
  }
  const exams = query.data.filter((exam) => exam.status === 'IN_PROGRESS');
  setRead({ key, exams });
  return { list: { state: 'ready', exams }, fetchStatus: 'idle', retry: NO_RETRY };
}

export interface ExamSheetOptions {
  /**
   * Asked when the window gets the focus back; `false` skips that reload (the exam screen
   * holds it while a mark is on its way, so the optimistic marks do not flicker).
   */
  canReloadOnFocus?: () => boolean;
}

/**
 * `GET /events/{id}/exams/{student_id}` (§ 6.4): the exam, its items with the marks and the
 * RN007 summary. Reloaded whenever the window gets the focus back, so two examiners on the
 * same exam see each other's marks (set here explicitly, not only as the app default).
 */
export function useExamSheet(
  eventId: string,
  studentId: string,
  { canReloadOnFocus }: ExamSheetOptions = {},
) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.examSheet(eventId, studentId),
    queryFn: () => getExamSheet(api, eventId, studentId),
    refetchOnWindowFocus: canReloadOnFocus
      ? () => (canReloadOnFocus() ? 'always' : false)
      : 'always',
  });
}

/** What the confirmation of "Remover presença" knows of the marks of the exam (RN020). */
export type MarkCount =
  | { state: 'loading' }
  | { state: 'failed' }
  | {
      /**
       * The sheet already shows that the removal cannot work (#199): the exam was decided (RN010)
       * or the API does not find it (404, removed elsewhere) or its event. No `DELETE` goes.
       */
      state: 'outdated';
      /**
       * The refusal the `DELETE` would get (`isRemovalOutdated`): the 404 of the read as it came,
       * or the API's 409 "Exame já decidido" for a decided exam.
       */
      error: ApiError;
    }
  | {
      state: 'ready';
      /** Items marked: `summary.THEORY.marked` + `summary.PRACTICE.marked`. */
      count: number;
      /** The exam the sheet brought (the one the removal deletes). */
      examId: string;
    };

/** The count of a finished read of the sheet (`undefined`: it failed with `error`). */
function markCountOf(sheet: ExamSheet | undefined, error: unknown): MarkCount {
  if (sheet === undefined) {
    return error instanceof ApiError && error.status === 404
      ? { state: 'outdated', error }
      : { state: 'failed' };
  }
  if (sheet.exam.status !== 'IN_PROGRESS') {
    return { state: 'outdated', error: new ApiError(409, MSG_EXAM_ALREADY_DECIDED) };
  }
  return {
    state: 'ready',
    count: sheet.summary.THEORY.marked + sheet.summary.PRACTICE.marked,
    examId: sheet.exam.id,
  };
}

/**
 * The marks of a student's exam, read for the confirmation of "Remover presença" (RN020, #199):
 * `GET /events/{id}/exams/{student_id}`, the sheet the exam screen reads, goes to the API
 * whenever the caller mounts; a cached sheet (maybe old) never stands in for that answer
 * (`isFetchedAfterMount`). `failed`: the read failed after its retries; the confirmation goes on
 * with a question that does not count. `outdated`: the sheet shows the exam decided, or the read
 * got a 404; the confirmation says so as a refusal of the API (`useRemovalOutdated` catches the
 * screen up). Mount it once per opening of the confirmation.
 *
 * Counted once per mount, as `useEventInProgressCount`: the first answer stays, and the read
 * stops there (`enabled` turns false), so the removal that reloads what is under the event, or
 * forgets this sheet, does not read it again while the dialog fades out. The question never
 * changes under the examiner; a mark made after the read is deleted with the exam all the same.
 */
export function useExamMarkCount(eventId: string, studentId: string): MarkCount {
  const api = useApi();
  const key = hashKey(queryKeys.examSheet(eventId, studentId));
  const [counted, setCounted] = useState<{ key: string; result: MarkCount } | null>(null);
  const done = counted?.key === key;
  const query = useQuery({
    queryKey: queryKeys.examSheet(eventId, studentId),
    queryFn: () => getExamSheet(api, eventId, studentId),
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    enabled: !done,
  });
  if (done) return counted.result;
  if (!query.isFetchedAfterMount) return { state: 'loading' };
  const result = markCountOf(query.isError ? undefined : query.data, query.error);
  setCounted({ key, result });
  return result;
}

/**
 * `GET /examiners`: active examiners, to show who decided an exam and to choose the sensei
 * (§ 6.6). `enabled: false` skips the request (only the admin master chooses the sensei).
 */
export function useExaminers(enabled = true) {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.examiners, queryFn: () => listExaminers(api), enabled });
}

/**
 * What the API just said of an event's exams (#144, step 4d-1): an attendance confirmed, or a
 * change of profile refused because the event has exams (`true`); an attendance removed (`false`:
 * the event may still have others, the read says). The recorded write of the event, if any, takes
 * it (`recordEventExamsChange`), so its overlay never hides the `has_exams` of a newer read, and
 * the cached events list gets it at once where that write covers it. The caller reloads the list.
 */
function noteEventExams(queryClient: QueryClient, eventId: string, hasExams: boolean): void {
  recordEventExamsChange(queryClient, eventId, hasExams);
  queryClient.setQueryData<ExamEvent[]>(
    queryKeys.events,
    (current) => current && overlayRecentEventWrites(queryClient, current),
  );
}

/**
 * An attendance confirmed (`true`) or removed (`false`) in the event (RN005, RN020): the API
 * changed the event's exams, so `has_exams` in the cached events list may be old (#144, step
 * 4d-1). It is noted (`noteEventExams`) and the list reloads; only the list, not what is cached
 * under the event.
 */
function reloadEventsAfterAttendance(
  queryClient: QueryClient,
  eventId: string,
  hasExams: boolean,
): void {
  noteEventExams(queryClient, eventId, hasExams);
  // Exact: `['events']` is also the prefix of the event exams and the exam sheets.
  void queryClient.invalidateQueries({ queryKey: queryKeys.events, exact: true });
}

/**
 * `POST /events/{id}/exams` (RN005). The new exam goes straight into the cached list, so
 * the row turns into "Abrir exame" at once; the events list reloads too, since the event now has
 * exams (`has_exams`, #144). A refusal (closed event, student changed, already confirmed by
 * someone else) reloads the event, its exams and the students, so the screen catches up with
 * the API.
 */
export function useConfirmAttendance(eventId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (studentId: string) => confirmAttendance(api, eventId, studentId),
    onSuccess: (exam) => {
      queryClient.setQueryData<ExamView[]>(queryKeys.eventExams(eventId), (current) =>
        current && !current.some((item) => item.student_id === exam.student_id)
          ? [...current, exam]
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.eventExams(eventId) });
      reloadEventsAfterAttendance(queryClient, eventId, true);
    },
    onError: (error) => {
      if (!(error instanceof ApiError) || ![400, 404, 409].includes(error.status)) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.eventExams(eventId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.events });
      void queryClient.invalidateQueries({ queryKey: queryKeys.allStudents });
    },
  });
}

/** The 404 of an exam that does not exist (or no longer: decided elsewhere is a 409). */
const MSG_EXAM_NOT_FOUND = 'Exame não encontrado';
/** The 400 of a write on a closed event (RN016). */
const MSG_EVENT_CLOSED = 'Evento encerrado';

/**
 * A refusal of `DELETE /events/{id}/exams/{student_id}` that says the situation changed (RN020):
 * the exam was decided (409 "Exame já decidido", RN010), or there is no exam (404 "Exame não
 * encontrado": removed by someone else) or no event any more (404). Trying again cannot work. The
 * other refusals (409 "Tente de novo", 503, the network) may be sent again.
 *
 * Since #210 (decision of 2026-12-02) the API removes the attendance in a closed event too, and no
 * longer answers 400 "Evento encerrado" here. That 400 is still taken as a changed situation only
 * for robustness: an older API may still be answering while the backend is deployed.
 */
export function isRemovalOutdated(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 404) return true;
  if (error.status === 409) return error.message === MSG_EXAM_ALREADY_DECIDED;
  return error.status === 400 && error.message === MSG_EVENT_CLOSED;
}

/** The exam of the removal no longer exists (404 "Exame não encontrado"). */
export function isExamNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.message === MSG_EXAM_NOT_FOUND;
}

export interface RemoveAttendanceVariables {
  eventId: string;
  studentId: string;
}

/** The exam leaves the cached list of the event, and its cached sheet is forgotten. */
function forgetRemovedExam(
  queryClient: QueryClient,
  { eventId, studentId }: RemoveAttendanceVariables,
) {
  queryClient.setQueryData<ExamView[]>(queryKeys.eventExams(eventId), (current) =>
    current?.filter((exam) => exam.student_id !== studentId),
  );
  queryClient.removeQueries({ queryKey: queryKeys.examSheet(eventId, studentId), exact: true });
}

/** The event's exams and the students reload. */
function reloadAfterRemoval(
  queryClient: QueryClient,
  { eventId, studentId }: RemoveAttendanceVariables,
) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.eventExams(eventId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.allStudents });
  void queryClient.invalidateQueries({ queryKey: queryKeys.student(studentId) });
}

/**
 * A refusal of the removal that says the situation changed (`isRemovalOutdated`): the event's
 * exams, the events and the students reload, so the screen catches up with the API; an exam that
 * no longer exists is forgotten too, and the event may have no exams left (`has_exams`, #144: the
 * read says). Nothing for the other errors.
 */
function catchUpAfterOutdatedRemoval(
  queryClient: QueryClient,
  error: unknown,
  variables: RemoveAttendanceVariables,
) {
  if (!isRemovalOutdated(error)) return;
  if (isExamNotFound(error)) {
    forgetRemovedExam(queryClient, variables);
    noteEventExams(queryClient, variables.eventId, false);
  }
  reloadAfterRemoval(queryClient, variables);
  // Exact: `['events']` is also the prefix of the event exams and the exam sheets.
  void queryClient.invalidateQueries({ queryKey: queryKeys.events, exact: true });
}

/**
 * The same catching up as a refusal of `useRemoveAttendance`, for a confirmation whose read of
 * the sheet already showed the change (`MarkCount` `outdated`, #199): no `DELETE` goes, and the
 * lists reload all the same.
 */
export function useRemovalOutdated(): (
  error: unknown,
  variables: RemoveAttendanceVariables,
) => void {
  const queryClient = useQueryClient();
  return (error, variables) => {
    catchUpAfterOutdatedRemoval(queryClient, error, variables);
  };
}

/**
 * `DELETE /events/{id}/exams/{student_id}` (RN020): removes an attendance confirmed by mistake.
 * The exam leaves the cached list of the event at once and its cached sheet is forgotten, so the
 * row goes back to how it was before the attendance; then the event's exams and the students
 * reload (the student is free again, also in the other events, and the history lost the exam),
 * and the events list too (the event may have no exams left, `has_exams`, #144). A refusal that
 * says the situation changed (`isRemovalOutdated`) reloads the event's exams, the events and the
 * students, so the screen catches up with the API; one of an exam that no longer exists forgets
 * it too.
 */
export function useRemoveAttendance() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ eventId, studentId }: RemoveAttendanceVariables) =>
      removeAttendance(api, eventId, studentId),
    onSuccess: (_nothing, variables) => {
      forgetRemovedExam(queryClient, variables);
      reloadAfterRemoval(queryClient, variables);
      reloadEventsAfterAttendance(queryClient, variables.eventId, false);
    },
    onError: (error, variables) => {
      catchUpAfterOutdatedRemoval(queryClient, error, variables);
    },
  });
}

/** `GET /settings`: the academy settings, here for who the sensei is (RN008). */
export function useSettings() {
  const api = useApi();
  return useQuery({ queryKey: queryKeys.settings, queryFn: () => getSettings(api) });
}

/** `PUT /settings` refusals after which the screen reloads the settings (§ 6.6). */
const MSG_ONLY_MASTER_CHOOSES_SENSEI = 'Somente o administrador master escolhe o sensei';
const MSG_SENSEI_NOT_ACTIVE_EXAMINER = 'O sensei precisa ser um examinador ativo';

/**
 * `PUT /settings` (§ 3.7, § 6.6). The answer (same as the `GET`) goes straight into the cache,
 * after cancelling a read still on its way, so an older answer never takes the saved data
 * back. A refusal about the sensei reloads what made it: the stored sensei changed meanwhile
 * (403 for a non-master), or the chosen one is no longer an active examiner (400: the settings
 * and the examiners). With no answer (network, 504) the settings may have been saved: they
 * reload too.
 */
export function useUpdateSettings() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AcademySettingsInput) => updateSettings(api, input),
    onSuccess: async (saved) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.settings });
      queryClient.setQueryData<AcademySettings>(queryKeys.settings, saved);
    },
    onError: (error) => {
      if (!(error instanceof ApiError)) return;
      const unknownOutcome = error.status === NETWORK_ERROR_STATUS || error.status === 504;
      if (
        unknownOutcome ||
        error.message === MSG_ONLY_MASTER_CHOOSES_SENSEI ||
        error.message === MSG_SENSEI_NOT_ACTIVE_EXAMINER
      ) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
      }
      if (error.message === MSG_SENSEI_NOT_ACTIVE_EXAMINER) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.examiners });
      }
    },
  });
}

/**
 * How long a logo read stays fresh: below the 300 s of its pre-signed URL, so a reload on
 * window focus or on opening the screen again brings a URL still valid. A URL that expires
 * while the screen stays open is replaced by the screen when the image fails to load.
 */
export const LOGO_STALE_TIME_MS = 240_000;

/** `GET /settings/logos/{slot}` (§ 6.6): `null` is the empty slot. */
export function useLogo(slot: LogoSlot) {
  const api = useApi();
  return useQuery({
    queryKey: queryKeys.logo(slot),
    queryFn: () => getLogo(api, slot),
    staleTime: LOGO_STALE_TIME_MS,
  });
}

/**
 * The mark "the logo may have changed" of a slot (§ 6.6, RN012): a write stored the logo, or
 * may have, and no read of the slot has worked since. While it is on, the cached logo (or the
 * empty slot) may not be what the slot has: the screen shows the read error with "Tentar de
 * novo" (or "Carregando logo…" while a read is on its way; a read paused until the network is
 * back is the read error), never that preview and never "Trocar"/"Remover".
 *
 * It lives in the `QueryClient` (`queryKeys.logoChange`), not in the screen, so it outlives
 * the slot panel (leaving the screen and coming back) and ends with the session (`clear`).
 * - On: `useUploadLogo` and `useDeleteLogo`, when the write stored the logo (PUT 200) or may
 *   have (no answer, 504, 5xx) and the read again, awaited, did not bring the slot: it failed,
 *   or did not run because no screen shows the slot.
 * - Off: only a read of the slot that works (its answer reaches the cache, `watchLogoReads`),
 *   and the 204 of a removal, which says the slot is empty as a read would.
 */
export interface LogoChange {
  /**
   * `stored`: the API stored the logo sent (PUT 200), so the read that turns the mark off
   * brings it and the screen says "salvo". `unknown`: the write may or may not have happened.
   */
  outcome: 'stored' | 'unknown';
}

const LOGO_SLOTS: readonly LogoSlot[] = ['primary', 'secondary'];

/** The slot whose logo read has this query hash (`['logos', slot]`), or null. */
function logoSlotOf(queryHash: string): LogoSlot | null {
  return LOGO_SLOTS.find((slot) => hashKey(queryKeys.logo(slot)) === queryHash) ?? null;
}

/** The clients whose cache already turns the logo marks off (one listener per session). */
const watchedClients = new WeakSet<QueryClient>();

/**
 * Turns a slot's mark off when a read of the slot works: the answer of the `GET` reaches the
 * cache (the `success` of a fetch). A read cancelled or answered too late for the cache never
 * gets here, and neither does data the screen puts in the cache itself (`setQueryData`).
 */
function watchLogoReads(queryClient: QueryClient): void {
  if (watchedClients.has(queryClient)) return;
  watchedClients.add(queryClient);
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) {
      return;
    }
    const slot = logoSlotOf(event.query.queryHash);
    if (slot === null) return;
    const markKey = queryKeys.logoChange(slot);
    if (queryClient.getQueryData<LogoChange | null>(markKey)) {
      queryClient.setQueryData<LogoChange | null>(markKey, null);
    }
  });
}

function markLogoChanged(queryClient: QueryClient, slot: LogoSlot, change: LogoChange): void {
  watchLogoReads(queryClient);
  queryClient.setQueryData<LogoChange | null>(queryKeys.logoChange(slot), change);
}

/**
 * Reads the slot again after a write and says whether the read brought it. A read already on
 * its way (asked before the write) is cancelled first, so only a read asked after the write
 * can answer. With no screen on the slot nothing is read: that is not a confirmation.
 */
async function readLogoAgain(queryClient: QueryClient, slot: LogoSlot): Promise<boolean> {
  const queryKey = queryKeys.logo(slot);
  await queryClient.cancelQueries({ queryKey, exact: true });
  await queryClient.invalidateQueries({ queryKey, exact: true });
  const state = queryClient.getQueryState(queryKey);
  return state?.status === 'success' && !state.isInvalidated;
}

/** Reads the slot again; when the read does not bring it, the slot's mark goes on. */
async function confirmLogoWrite(
  queryClient: QueryClient,
  slot: LogoSlot,
  outcome: LogoChange['outcome'],
): Promise<boolean> {
  const read = await readLogoAgain(queryClient, slot);
  if (!read) markLogoChanged(queryClient, slot, { outcome });
  return read;
}

/** The slot's mark (`LogoChange`), or `null` while it is off. */
export function useLogoChange(slot: LogoSlot): LogoChange | null {
  const { data } = useQuery<LogoChange | null>({
    queryKey: queryKeys.logoChange(slot),
    // Never fetched: only the writes of the slot and its reads change it.
    queryFn: skipToken,
    initialData: null,
    staleTime: Infinity,
    // Kept for the whole session, also while no screen shows the slot.
    gcTime: Infinity,
  });
  return data ?? null;
}

/** Whether a failed logo write may have been stored anyway (no answer, 504 or 5xx). */
function logoMayHaveChanged(error: unknown): error is ApiError {
  return (
    error instanceof ApiError && (error.status === NETWORK_ERROR_STATUS || error.status >= 500)
  );
}

/** How a stored logo ended: whether the read again brought its new URL. */
export interface LogoUploadResult {
  /**
   * `false` when the logo was stored but the read again did not bring it: the slot's mark is
   * on (`useLogoChange`) until a read works.
   */
  reloaded: boolean;
}

/**
 * `PUT /settings/logos/{slot}` (RN012). The answer has no URL: the slot is read again, and the
 * mutation only ends when that read is over, so the preview never shows the old image after
 * "salvo". When the read fails the logo is stored all the same: the mutation succeeds with
 * `reloaded: false`, and the slot's mark goes on.
 * A 400 or 413 stores nothing (the logo stays). With no answer, a 504 or a 5xx the file may be
 * in the bucket already (README, "Ordem das gravações"): the slot is read again before the
 * error comes out, and the mark goes on when that read fails. The exception is a 503 on an
 * empty slot: its metadata was not stored, so the slot is still empty (the `GET` answers 404).
 */
export function useUploadLogo(slot: LogoSlot) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: mutationKeys.logoUpload(slot),
    mutationFn: async (input: LogoUploadInput): Promise<LogoUploadResult> => {
      const wasEmpty = queryClient.getQueryData(queryKeys.logo(slot)) === null;
      try {
        await uploadLogo(api, slot, input);
      } catch (error) {
        if (logoMayHaveChanged(error)) {
          const read = await readLogoAgain(queryClient, slot);
          const stillEmpty = wasEmpty && error.status === 503;
          if (!read && !stillEmpty) markLogoChanged(queryClient, slot, { outcome: 'unknown' });
        }
        throw error;
      }
      return { reloaded: await confirmLogoWrite(queryClient, slot, 'stored') };
    },
  });
}

/**
 * `DELETE /settings/logos/{slot}`: the slot becomes empty in the cache, after cancelling a
 * read on its way, and its mark goes off (the 204 says the slot is empty). With no answer or a
 * 5xx the metadata may be gone already: the slot is read again before the error comes out, and
 * the mark goes on when that read fails.
 */
export function useDeleteLogo(slot: LogoSlot) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: mutationKeys.logoRemove(slot),
    mutationFn: async () => {
      try {
        await deleteLogo(api, slot);
      } catch (error) {
        if (logoMayHaveChanged(error)) await confirmLogoWrite(queryClient, slot, 'unknown');
        throw error;
      }
    },
    onSuccess: async () => {
      await queryClient.cancelQueries({ queryKey: queryKeys.logo(slot) });
      queryClient.setQueryData<LogoView | null>(queryKeys.logo(slot), null);
      queryClient.setQueryData<LogoChange | null>(queryKeys.logoChange(slot), null);
    },
  });
}

/** A send (`useUploadLogo`) or a removal (`useDeleteLogo`) of a logo slot. */
export type LogoWriteKind = 'upload' | 'remove';

/** A write of a logo slot as the mutation cache has it, also after its panel is gone. */
export interface LogoWrite {
  /** The mutation's id: tells one write from another. */
  id: number;
  kind: LogoWriteKind;
  status: MutationStatus;
  /** A send that worked: whether the read again brought the logo sent (`LogoUploadResult`). */
  reloaded: boolean;
  error: unknown;
}

function wasReloaded(data: unknown): boolean {
  return typeof data === 'object' && data !== null && 'reloaded' in data && data.reloaded === true;
}

/**
 * The slot's writes, oldest first, from every slot panel (`mutationKeys.logoWrite`). A write
 * goes on after its panel is gone (the screen was left): the panel opened next sees it pending
 * and, when it ends, how it ended. Ended writes stay for the mutation cache time (5 minutes).
 */
export function useLogoWrites(slot: LogoSlot): LogoWrite[] {
  return useMutationState({
    filters: { mutationKey: mutationKeys.logoWrite(slot) },
    select: (mutation): LogoWrite => ({
      id: mutation.mutationId,
      kind: mutation.options.mutationKey?.at(-1) === 'remove' ? 'remove' : 'upload',
      status: mutation.state.status,
      reloaded: wasReloaded(mutation.state.data),
      error: mutation.state.error,
    }),
  });
}

/** API messages after which the screen reloads what it shows (RN008, RN010). */
export const MSG_EXAM_ALREADY_DECIDED = 'Exame já decidido';
const MSG_SENSEI_ONLY = 'Somente o sensei pode decidir o exame';
const MSG_NO_SENSEI = 'Defina o sensei nas configurações da academia';
const MSG_GRADUATION_CHANGED =
  'A graduação do aluno mudou desde a presença. Confira antes de decidir.';

/** The exam was decided meanwhile (by another device, or a repeated request). */
export function isAlreadyDecided(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.message === MSG_EXAM_ALREADY_DECIDED
  );
}

/**
 * `POST /events/{id}/exams/{student_id}/decision` (RN008). The decided exam goes straight
 * into the cached sheet, so the screen turns read-only at once (RN010); then the exam, the
 * event's exams and the students reload (RN009 changed the student's graduation). A refusal
 * reloads what made it: the exam ("Exame já decidido", graduation changed), the settings
 * (sensei changed or removed) or the student.
 */
export function useDecideExam(eventId: string, studentId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const reloadExam = () => {
    // Under `eventExams`: also reloads this exam's sheet.
    void queryClient.invalidateQueries({ queryKey: queryKeys.eventExams(eventId) });
  };
  const reloadStudents = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.allStudents });
    void queryClient.invalidateQueries({ queryKey: queryKeys.student(studentId) });
  };
  return useMutation({
    mutationFn: (input: DecisionInput) => decideExam(api, eventId, studentId, input),
    onSuccess: ({ exam }) => {
      queryClient.setQueryData<ExamSheet>(
        queryKeys.examSheet(eventId, studentId),
        (sheet) => sheet && { ...sheet, exam: { ...sheet.exam, ...exam } },
      );
      reloadExam();
      reloadStudents();
    },
    onError: (error) => {
      if (!(error instanceof ApiError)) return;
      if (error.status === 404 || isAlreadyDecided(error)) {
        reloadExam();
      } else if (error.message === MSG_SENSEI_ONLY || error.message === MSG_NO_SENSEI) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
      } else if (error.message === MSG_GRADUATION_CHANGED) {
        reloadExam();
        reloadStudents();
      }
    },
  });
}

/** The 404 of the routes that take a requirement profile when it does not exist (#144). */
export const MSG_PROFILE_NOT_FOUND = 'Perfil de requisitos não encontrado';
/** The 409s of an item write while its profile copies or is being deleted (RN017, #144). */
export const MSG_PROFILE_COPYING =
  'O perfil ainda está sendo copiado. Aguarde o fim da cópia para alterar os itens.';
export const MSG_PROFILE_ITEMS_DELETING =
  'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.';

/**
 * The API answered 404 "Perfil de requisitos não encontrado": the profile no longer exists
 * (deleted by another examiner). Reading or writing under it again cannot work.
 */
export function isProfileNotFound(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 404 && error.message === MSG_PROFILE_NOT_FOUND
  );
}

/** How often a profile is read again while it copies (`backend/README.md`: 5 s or more). */
export const PROFILE_REREAD_MS = 5000;

/** Whether a query key is one of the requirements lists of this profile (any belt and kind). */
function isProfileRequirementsKey(key: readonly unknown[], profileId: string): boolean {
  if (key[0] !== queryKeys.allRequirements[0]) return false;
  // The second part of the key is the list's `RequirementFilters`.
  return profileIdOf(key[1] ?? {}) === profileId;
}

/** The cached list of profiles, where the screen reads them. */
function cachedProfiles(queryClient: QueryClient): RequirementProfile[] | undefined {
  return queryClient.getQueryData<RequirementProfile[]>(queryKeys.requirementProfiles);
}

/**
 * A profile read (the list or the reread of one profile, from a request that started at
 * `startedAt`, by `profileClock`), as it goes to the cache (`cached`, the list as it is when the
 * read lands): a late answer never takes a profile seen ready back to `COPYING`
 * (`readyProfiles`), nor a copy this session resumed back to stalled, nor the name of a profile
 * this session renamed back to the old one, nor a profile whose deletion this session started
 * (or resumed) out of `DELETING` or back to "Exclusão parada" (`recentProfiles`). The name and
 * the deletion are settled first, so what `readyProfiles` records of the profile is what the
 * screen shows.
 */
function settleProfile(
  queryClient: QueryClient,
  read: RequirementProfile,
  cached: readonly RequirementProfile[] | undefined,
  startedAt: number,
): RequirementProfile {
  const named = settleRenamedProfile(queryClient, read, startedAt);
  const deleting = settleDeletedProfile(queryClient, named, cached, startedAt);
  const settled = settleProfileRead(queryClient, deleting, cached);
  return settleResumedCopy(queryClient, settled, cached, startedAt);
}

/**
 * Profiles read again (the list or one of them), compared with the cached list they are about to
 * replace: the lists of a profile whose copy was going on and no longer is reload, now complete
 * (a profile in copy lists only what was already copied). The end is recorded: a list read right
 * after it is read once more a moment later (`useRequirements`, `recentProfiles`).
 */
function reloadEndedCopies(queryClient: QueryClient, read: readonly RequirementProfile[]): void {
  const cached = cachedProfiles(queryClient);
  for (const profile of read) {
    const before = cached?.find((item) => item.id === profile.id);
    if (before?.status !== 'COPYING' || profile.status === 'COPYING') continue;
    recordCopyEnd(queryClient, profile.id);
    void queryClient.invalidateQueries({
      predicate: (query) => isProfileRequirementsKey(query.queryKey, profile.id),
    });
  }
}

/**
 * A profile the API no longer has (404 "Perfil de requisitos não encontrado"): it leaves the
 * cached list at once, so a screen that shows it goes back to the main one, and the list reloads.
 * The main profile always exists and never leaves.
 */
function forgetRequirementProfile(queryClient: QueryClient, id: string): void {
  if (id === MAIN_PROFILE_ID) return;
  queryClient.setQueryData<RequirementProfile[]>(queryKeys.requirementProfiles, (list) =>
    list?.filter((profile) => profile.id !== id),
  );
  void queryClient.invalidateQueries({ queryKey: queryKeys.requirementProfiles, exact: true });
}

/**
 * A read about one profile (its items, its reread): its result, or its error once it is final.
 * A 404 of the profile leaves it out of the cached profiles (`forgetRequirementProfile`), except
 * for a profile this session created a moment ago: that 404 is taken as passing, and the read
 * goes again after a short wait, a few times (`recentProfiles`), before the profile counts as
 * gone. A read cancelled during the wait (the screen left) forgets nothing.
 *
 * `signal` is read only for a wait: TanStack cancels a query whose function took its signal when
 * the screen leaves, and the reads of the profiles keep their behavior otherwise.
 */
async function readProfileOrForget<T>(
  queryClient: QueryClient,
  profileId: string,
  signal: () => AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await read();
    } catch (error) {
      if (!isProfileNotFound(error)) throw error;
      if (tries < CREATED_PROFILE_RETRIES && isRecentlyCreated(queryClient, profileId)) {
        if (await waitBeforeProfileRead(CREATED_PROFILE_RETRY_MS, signal())) continue;
        throw error;
      }
      forgetRequirementProfile(queryClient, profileId);
      throw error;
    }
  }
}

/**
 * A refusal of an item write that says the profile is not what the screen shows (#144): gone
 * (404 of the POST), copying or being deleted (409). The profile leaves the list or the list
 * reloads, and the screen shows its state (read only).
 */
function reloadProfilesOnRefusal(
  queryClient: QueryClient,
  error: unknown,
  profileId: string | undefined,
): void {
  if (!(error instanceof ApiError)) return;
  if (isProfileNotFound(error) && profileId !== undefined) {
    forgetRequirementProfile(queryClient, profileId);
  } else if (
    error.status === 409 &&
    (error.message === MSG_PROFILE_COPYING || error.message === MSG_PROFILE_ITEMS_DELETING)
  ) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.requirementProfiles, exact: true });
  }
}

/**
 * `GET /requirement-profiles` (§ 6.5, #144), in the order of the API: the main profile first,
 * then by name. A profile whose copy ended since the cached list reloads its items. A late list
 * never takes a profile seen ready back to `COPYING` (`readyProfiles`), nor a copy the session
 * resumed after the list started back to stalled, nor the name of a profile the session renamed
 * after the list started back to the old one (the profile goes where the API lists it under the
 * new name), nor takes out a profile the session created a moment ago (`recentProfiles`).
 */
export function useRequirementProfiles() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.requirementProfiles,
    queryFn: async () => {
      const startedAt = profileClock();
      const listed = await listRequirementProfiles(api);
      const cached = cachedProfiles(queryClient);
      const settled = listed.map((profile) =>
        settleProfile(queryClient, profile, cached, startedAt),
      );
      const read = keepRecentlyCreated(queryClient, placeRenamed(listed, settled), cached);
      reloadEndedCopies(queryClient, read);
      return read;
    },
  });
}

/**
 * Reads one profile again every `PROFILE_REREAD_MS` while `enabled` (the screen shows it copying
 * or being deleted, not stalled, #144), from one interval after the list that showed it; never
 * while the tab is hidden, and no more once the screen goes or shows another profile. Each answer
 * takes the profile's place in the cached list, where the screen reads it; the end of the copy
 * reloads its items, and a 404 (the end of a deletion) takes it out of the list (a profile just
 * created by the session is read again first, `readProfileOrForget`). A late answer never takes
 * a profile whose deletion the session started back out of `DELETING` (`recentProfiles`), nor a
 * profile seen ready (by the list,
 * meanwhile) back to `COPYING` (`readyProfiles`), nor a copy the session resumed after the
 * reread started back to stalled, nor the name of a profile the session renamed after the reread
 * started back to the old one (`recentProfiles`). A new name (another examiner renamed it) moves
 * the profile to where the API lists it.
 */
export function useRequirementProfileReread(id: string, enabled: boolean) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.requirementProfile(id),
    queryFn: async (context) => {
      const startedAt = profileClock();
      const answer = await readProfileOrForget(
        queryClient,
        id,
        () => context.signal,
        () => getRequirementProfile(api, id),
      );
      const read = settleProfile(queryClient, answer, cachedProfiles(queryClient), startedAt);
      reloadEndedCopies(queryClient, [read]);
      queryClient.setQueryData<RequirementProfile[]>(queryKeys.requirementProfiles, (list) =>
        list ? withProfileUpdate(list, read) : list,
      );
      return read;
    },
    enabled,
    refetchInterval: enabled ? PROFILE_REREAD_MS : false,
    // The profile as the list showed it, as old as the list: the first reread comes one
    // interval after it, not at once.
    initialData: () => cachedProfiles(queryClient)?.find((profile) => profile.id === id),
    initialDataUpdatedAt: () =>
      queryClient.getQueryState(queryKeys.requirementProfiles)?.dataUpdatedAt,
    staleTime: PROFILE_REREAD_MS,
  });
}

/**
 * `POST /requirement-profiles` (§ 6.5, #144). On the 202 the new profile, copying, goes into the
 * cached profiles at once, where the API lists it, and the session records it (`recentProfiles`):
 * a list of profiles on its way, read before the creation, is cancelled (it lacks the new one).
 * A 404 or a 409 says the profiles are not what the screen has (the source, the names, the
 * limit): they reload.
 */
export function useCreateRequirementProfile() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RequirementProfileCreateInput) => createRequirementProfile(api, input),
    onSuccess: async (created) => {
      recordCreatedProfile(queryClient, created.id);
      await queryClient.cancelQueries({ queryKey: queryKeys.requirementProfiles, exact: true });
      queryClient.setQueryData<RequirementProfile[]>(queryKeys.requirementProfiles, (list) =>
        list ? withProfile(list, created) : list,
      );
    },
    onError: (error) => {
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.requirementProfiles,
          exact: true,
        });
      }
    },
  });
}

/**
 * `POST /requirement-profiles/{id}/copy` (§ 6.5, #144): resumes a stalled copy. On the 202 the
 * profile, copying again, takes its place in the cached profiles, and its reread comes one
 * interval later (`useRequirementProfileReread`). The session records the resume: a read of the
 * profiles on its way, read on the server before it (the list reloaded when the window got the
 * focus back, a reread), lands without taking the profile back to "Cópia parada"
 * (`recentProfiles`). A 404 takes it out (gone); a 409 says it is no
 * longer stalled (its copy ended, someone resumed it, it is being deleted): the profiles reload.
 * A 503 changes nothing: it is still stalled, and may be resumed again.
 */
export function useResumeRequirementProfileCopy() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    // The 202 comes with the name the profile had on the server: one renamed by the session
    // while the resume was on its way keeps its new name (`settleRenamedProfile`).
    mutationFn: async (id: string) => {
      const startedAt = profileClock();
      const resumed = await resumeRequirementProfileCopy(api, id);
      return settleRenamedProfile(queryClient, resumed, startedAt);
    },
    onSuccess: (resumed) => {
      recordResumedCopy(queryClient, resumed);
      const read = settleProfileRead(queryClient, resumed, cachedProfiles(queryClient));
      queryClient.setQueryData<RequirementProfile[]>(queryKeys.requirementProfiles, (list) =>
        list?.map((profile) => (profile.id === read.id ? read : profile)),
      );
      queryClient.setQueryData<RequirementProfile>(queryKeys.requirementProfile(read.id), read);
    },
    onError: (error, id) => {
      if (isProfileNotFound(error)) {
        forgetRequirementProfile(queryClient, id);
      } else if (error instanceof ApiError && error.status === 409) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.requirementProfiles,
          exact: true,
        });
      }
    },
  });
}

/** The 409 of a rename (or a resume) while the profile is being deleted (#144). */
export const MSG_PROFILE_DELETING = 'O perfil está sendo excluído';
/** The 409 of a name another profile has, without case and accents (#144). */
export const MSG_PROFILE_NAME_TAKEN = 'Já existe um perfil de requisitos com este nome';

/**
 * `PUT /requirement-profiles/{id}` (§ 6.5, #144): renames a profile other than the main one. On
 * the 200 the profile takes its place in the cached profiles under the new name, where the API
 * lists it (the main one first, then by name; `withProfileUpdate`), and in its reread, if any.
 * The session records the rename: a read of the profiles on its way, started before the 200,
 * lands without taking the old name back (`recentProfiles`). A 404 takes the profile out (gone);
 * a 403 or a 409 says the profiles are not what the screen has (the main one, a profile being
 * deleted, a name taken, another change on its way): they reload. A 503 changes nothing.
 */
export function useRenameRequirementProfile() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: RequirementProfileRenameInput }) =>
      renameRequirementProfile(api, id, input),
    onSuccess: (renamed) => {
      recordRenamedProfile(queryClient, renamed);
      // What the screen has of the profile, under the new name: a 200 older than a read that
      // already landed (one that saw the copy end, say) keeps that read, with the new name.
      const cached = cachedProfiles(queryClient)?.map((profile) =>
        profile.id === renamed.id ? { ...profile, name: renamed.name } : profile,
      );
      const settled = settleProfileRead(queryClient, renamed, cached);
      const read = settled.name === renamed.name ? settled : { ...settled, name: renamed.name };
      queryClient.setQueryData<RequirementProfile[]>(queryKeys.requirementProfiles, (list) =>
        list ? withProfileUpdate(list, read) : list,
      );
      queryClient.setQueryData<RequirementProfile>(
        queryKeys.requirementProfile(read.id),
        (current) => current && read,
      );
    },
    onError: (error, { id }) => {
      if (isProfileNotFound(error)) {
        forgetRequirementProfile(queryClient, id);
      } else if (error instanceof ApiError && (error.status === 403 || error.status === 409)) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.requirementProfiles,
          exact: true,
        });
      }
    },
  });
}

/** The 409s of `DELETE /requirement-profiles/{id}` that say why it is not deleted (RN017, #144). */
export const MSG_PROFILE_IN_USE = 'O perfil é usado por um evento e não pode ser excluído';
export const MSG_DELETE_COPY_IN_PROGRESS =
  'A cópia deste perfil está em andamento. Aguarde o fim da cópia para excluí-lo.';
export const MSG_PROFILE_IS_COPY_SOURCE =
  'O perfil está sendo copiado para outro perfil. Aguarde o fim da cópia, ou exclua o perfil em cópia, para excluí-lo.';

/**
 * The 202 of a `DELETE /requirement-profiles/{id}` (#144, step 4c-2): the deletion started or
 * resumed. The session records it (`recentProfiles`): a read of the profiles on its way, read on
 * the server before it, lands without taking the profile out of `DELETING` or back to "Exclusão
 * parada", and the end of the deletion is the one it asked for. The profile takes its place in
 * the cached profiles and in its reread, which comes one interval later
 * (`useRequirementProfileReread`) while the deletion is not stalled.
 */
function applyDeletion(queryClient: QueryClient, deleted: RequirementProfile): void {
  recordDeletion(queryClient, deleted);
  const read = settleProfileRead(queryClient, deleted, cachedProfiles(queryClient));
  queryClient.setQueryData<RequirementProfile[]>(queryKeys.requirementProfiles, (list) =>
    list ? withProfileUpdate(list, read) : list,
  );
  queryClient.setQueryData<RequirementProfile>(queryKeys.requirementProfile(read.id), read);
}

/**
 * A refusal of a `DELETE /requirement-profiles/{id}`: a 404 takes the profile out (gone); for
 * "Retomar exclusão" (`ended`), that is the end of the deletion, recorded as the session's (the
 * screen says the profile was deleted). A 403 or a 409 says the profiles are not what the screen
 * has (an event uses it, a copy, another change on its way): they reload. A 503 or no answer
 * changes nothing.
 */
function reloadOnDeletionRefusal(
  queryClient: QueryClient,
  error: unknown,
  id: string,
  ended: boolean,
): void {
  if (isProfileNotFound(error)) {
    const shown = cachedProfiles(queryClient)?.find((profile) => profile.id === id);
    if (ended && shown) recordDeletion(queryClient, shown);
    forgetRequirementProfile(queryClient, id);
  } else if (error instanceof ApiError && (error.status === 403 || error.status === 409)) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.requirementProfiles, exact: true });
  }
}

/**
 * The `DELETE` of both mutations below. The 202 comes with the name the profile had on the
 * server: one renamed by the session while it was on its way keeps its new name.
 */
function useDeleteProfileRequest() {
  const api = useApi();
  const queryClient = useQueryClient();
  return async (id: string): Promise<RequirementProfile> => {
    const startedAt = profileClock();
    const deleted = await deleteRequirementProfile(api, id);
    return settleRenamedProfile(queryClient, deleted, startedAt);
  };
}

/**
 * "Excluir perfil" (§ 6.5, #144, step 4c-2): `DELETE /requirement-profiles/{id}` of a profile that
 * is not the main one, ready or with its copy stalled. On the 202 the profile shows "Excluindo…"
 * (or "Exclusão parada", when its start failed), and the session records the deletion
 * (`applyDeletion`). A 404 takes the profile out (gone: someone else deleted it); a 403 or a 409
 * reloads the profiles (RN017: an event uses it, a copy goes on); a 503 changes nothing.
 */
export function useDeleteRequirementProfile() {
  const queryClient = useQueryClient();
  const request = useDeleteProfileRequest();
  return useMutation({
    mutationFn: request,
    onSuccess: (deleted) => {
      applyDeletion(queryClient, deleted);
    },
    onError: (error, id) => {
      reloadOnDeletionRefusal(queryClient, error, id, false);
    },
  });
}

/**
 * "Retomar exclusão" (§ 6.5, #144, step 4c-2): the same `DELETE`, for a stalled deletion. On the
 * 202 the deletion goes on again ("Excluindo…", read again every 5 s; `applyDeletion`). A 404 says
 * the deletion ended meanwhile: the profile goes out, as the session asked; a 409 reloads the
 * profiles; a 503 changes nothing (still stalled, a new try may go).
 */
export function useResumeRequirementProfileDeletion() {
  const queryClient = useQueryClient();
  const request = useDeleteProfileRequest();
  return useMutation({
    mutationFn: request,
    onSuccess: (resumed) => {
      applyDeletion(queryClient, resumed);
    },
    onError: (error, id) => {
      reloadOnDeletionRefusal(queryClient, error, id, true);
    },
  });
}

/**
 * Whether this session asked for the deletion of a profile (`recentProfiles`): the profile as it
 * was recorded then, or `undefined`. A profile that leaves the screen after that was deleted as
 * asked, not by someone else.
 */
export function useSessionDeletions(): (id: string) => RequirementProfile | undefined {
  const queryClient = useQueryClient();
  return (id) => deletionOf(queryClient, id);
}

/**
 * The filters as the key of their list: the main profile is the absent one, as the API reads it
 * (`profileIdOf`), so `profile_id: 'main'` and no profile name one list, with the key it had
 * before the profiles. Every other profile has its own lists (#144).
 */
function listFilters(filters: RequirementFilters): RequirementFilters {
  const profileId = profileIdOf(filters);
  return { ...filters, profile_id: profileId === MAIN_PROFILE_ID ? undefined : profileId };
}

/**
 * `GET /requirements` of one filter, in sheet order (`sort_order`). `enabled: false` waits
 * (the screen needs the belts to know its default belt). The answer goes through the recent
 * writes before reaching the cache: a late read of the `by_belt` GSI never undoes a write
 * the API has confirmed (see `recentRequirementWrites`). A 404 of the profile takes it out of
 * the cached profiles (#144), after a few new tries for a profile the session just created
 * (`readProfileOrForget`).
 *
 * A list whose read started less than `COPY_END_SECOND_READ_MS` after the session saw the copy
 * of its profile end is read once more, that long after it landed (only while the screen shows
 * it): the index of the items is eventually consistent, and the last items copied may have been
 * missing from it (#144). The read that follows starts later than that, so it is the only one.
 */
export function useRequirements(requested: RequirementFilters, enabled = true) {
  const api = useApi();
  const queryClient = useQueryClient();
  const filters = listFilters(requested);
  const profileId = profileIdOf(filters);
  return useQuery({
    queryKey: queryKeys.requirements(filters),
    queryFn: async (context) => {
      const startedAt = profileClock();
      const read = await readProfileOrForget(
        queryClient,
        profileId,
        () => context.signal,
        () => listRequirements(api, filters),
      );
      recordListRead(queryClient, hashKey(context.queryKey), startedAt);
      return overlayRecentWrites(queryClient, filters, read);
    },
    enabled,
    refetchInterval: (query) =>
      needsSecondRead(queryClient, profileId, query.queryHash) ? COPY_END_SECOND_READ_MS : false,
  });
}

export { compareRequirements, profileIdOf };

/**
 * Restarts the reads of these lists that are still on their first load (or retrying after an
 * error): a reload would only wait for such an older read, while a list with data has its
 * read replaced (TanStack's `cancelRefetch`). A restarted read goes back to the state before
 * it, with no data to lose; the active ones fetch again on the invalidation that follows, an
 * inactive one when it is shown again.
 */
function restartFirstLoads(
  queryClient: QueryClient,
  filters: { queryKey: readonly unknown[]; exact?: boolean },
): void {
  const firstLoads = queryClient.getQueryCache().findAll({
    ...filters,
    predicate: (query) => query.state.fetchStatus === 'fetching' && query.state.data === undefined,
  });
  for (const query of firstLoads) void query.cancel({ revert: true });
}

/**
 * A write confirmed by the API (`saved`, or `null` for an id that no longer exists): it is
 * recorded, laid over every cached list at once, and the lists reload (their answers go
 * through the same record, so a late one is corrected, never cancelled). The exam sheets in
 * cache reload too: their items and the RN007 totals come from the requirements (§ 6.4).
 *
 * The reload of a list that has data replaces a read still in flight (TanStack's
 * `cancelRefetch`), but a list still on its first load (or retrying after an error) would
 * only wait for that older read. So such a read is restarted first: it goes back to the
 * state before it, with no data to lose, and the active ones fetch again below; an inactive
 * one fetches when it is shown again.
 */
function applyConfirmedWrite(
  queryClient: QueryClient,
  id: string,
  saved: Requirement | null,
): void {
  recordRequirementWrite(queryClient, id, saved);
  const lists = queryClient.getQueriesData<Requirement[]>({
    queryKey: queryKeys.allRequirements,
  });
  for (const [key, data] of lists) {
    if (data === undefined) continue;
    const filters = (key[1] ?? {}) as RequirementFilters;
    queryClient.setQueryData<Requirement[]>(key, overlayRecentWrites(queryClient, filters, data));
  }
  restartFirstLoads(queryClient, { queryKey: queryKeys.allRequirements });
  void queryClient.invalidateQueries({ queryKey: queryKeys.allRequirements });
  void queryClient.invalidateQueries({ predicate: (query) => isExamSheetKey(query.queryKey) });
}

/** The 404 of `PUT`/`DELETE /requirements/{id}` when the item does not exist. */
const MSG_REQUIREMENT_NOT_FOUND = 'Requisito não encontrado';
/** The 409 of `PUT /requirements/{id}` that changes the belt or the kind of an item with answers (RN017). */
export const MSG_REQUIREMENT_LOCKED =
  'Não é possível trocar a faixa ou o tipo de um requisito com respostas registradas';

/**
 * A refusal of an edit or a deletion. 404 "Requisito não encontrado": the item no longer
 * exists (another examiner deleted it), so it is recorded as gone, as a confirmed deletion,
 * and a late read does not bring it back. Any other 404 or a 409: the list is behind the API
 * (answers registered meanwhile) and reloads.
 */
function reloadOnConflict(queryClient: QueryClient, id: string, error: unknown): void {
  if (!(error instanceof ApiError) || ![404, 409].includes(error.status)) return;
  if (error.status === 404 && error.message === MSG_REQUIREMENT_NOT_FOUND) {
    applyConfirmedWrite(queryClient, id, null);
  } else {
    void queryClient.invalidateQueries({ queryKey: queryKeys.allRequirements });
  }
}

/**
 * An event write confirmed by the API (`saved`, or `null` for an id that no longer exists):
 * it is recorded, laid over the cached list at once (so the exam day picks the right open
 * event), and the list reloads; its answer goes through the same record, so a late `Scan`
 * is corrected, never cancelled. After an edit, what is cached under the event (its exams
 * and exam sheets, which show its name and status) reloads too: a closed event blocks
 * attendance and marking (RN016). The students' exam notices reload too: a new or reopened
 * event may bring one, a closed or deleted event takes its notices away (RN019). Only a
 * guardian has them in the cache, so nothing is asked for an examiner.
 */
function applyConfirmedEventWrite(
  queryClient: QueryClient,
  id: string,
  saved: ExamEvent | null,
  { edited = false }: { edited?: boolean } = {},
): void {
  recordEventWrite(queryClient, id, saved);
  queryClient.setQueryData<ExamEvent[]>(
    queryKeys.events,
    (current) => current && overlayRecentEventWrites(queryClient, current),
  );
  // Exact: `['events']` is also the prefix of the event exams and the exam sheets.
  restartFirstLoads(queryClient, { queryKey: queryKeys.events, exact: true });
  void queryClient.invalidateQueries({ queryKey: queryKeys.events, exact: true });
  if (edited) void queryClient.invalidateQueries({ queryKey: queryKeys.eventExams(id) });
  void queryClient.invalidateQueries({ predicate: (query) => isExamNoticesKey(query.queryKey) });
}

/** The 404 of the routes under `/events/{id}` when the event does not exist. */
const MSG_EVENT_NOT_FOUND = 'Evento não encontrado';

/**
 * The API answered 404 "Evento não encontrado": the event no longer exists (another examiner
 * deleted it). Sending or reading again under it cannot work.
 */
export function isEventNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.message === MSG_EVENT_NOT_FOUND;
}

/**
 * The 409s of `POST /events` and `PUT /events/{id}` for a profile that is not ready (RN016, #144):
 * still copying, or being deleted. A profile that does not exist is the 404
 * `MSG_PROFILE_NOT_FOUND` (`isProfileNotFound`).
 */
export const MSG_EVENT_PROFILE_COPYING =
  'O perfil ainda está sendo copiado. Aguarde o fim da cópia para usá-lo em um evento.';
export const MSG_EVENT_PROFILE_DELETING =
  'O perfil está sendo excluído e não pode ser usado em um evento.';
/**
 * The 409 of `PUT /events/{id}` that changes the profile of an event with exams (RN016, #144);
 * nothing of the request is written, not even the name or the status.
 */
export const MSG_EVENT_PROFILE_LOCKED =
  'O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames';

/**
 * The API refused a change of the event's profile because the event has exams (409, RN016,
 * #144): `has_exams` was old. Sending the same change again cannot work.
 */
export function isEventProfileLocked(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.message === MSG_EVENT_PROFILE_LOCKED
  );
}

/**
 * The API refused the profile an event chose (`POST` or `PUT /events/{id}`, #144): it no longer
 * exists (404), it is still copying or it is being deleted (409). Choosing it again cannot work.
 */
export function isEventProfileUnusable(error: unknown): boolean {
  if (isProfileNotFound(error)) return true;
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    (error.message === MSG_EVENT_PROFILE_COPYING || error.message === MSG_EVENT_PROFILE_DELETING)
  );
}

/**
 * A refusal of the profile an event chose (`isEventProfileUnusable`, #144): the profiles are not
 * what the screen shows. One that no longer exists leaves the cached profiles (and they reload);
 * on a 409 they reload, and the screen shows the profile's state. `profileId`: the one sent.
 */
function reloadProfilesOnEventRefusal(
  queryClient: QueryClient,
  error: unknown,
  profileId: string,
): void {
  if (!isEventProfileUnusable(error)) return;
  if (isProfileNotFound(error)) forgetRequirementProfile(queryClient, profileId);
  else void queryClient.invalidateQueries({ queryKey: queryKeys.requirementProfiles, exact: true });
}

/**
 * A refusal of an edit or a deletion. 404 "Evento não encontrado": the event no longer exists
 * (another examiner deleted it), so it is recorded as gone and a late read does not bring it
 * back. A 409 (exams registered meanwhile): the list reloads; when the 409 says the event has
 * exams (a change of profile, #144), that is noted first (`noteEventExams`).
 */
function reloadEventsOnConflict(queryClient: QueryClient, id: string, error: unknown): void {
  if (!(error instanceof ApiError) || ![404, 409].includes(error.status)) return;
  if (error.status === 404 && error.message === MSG_EVENT_NOT_FOUND) {
    applyConfirmedEventWrite(queryClient, id, null);
  } else {
    if (isEventProfileLocked(error)) noteEventExams(queryClient, id, true);
    void queryClient.invalidateQueries({ queryKey: queryKeys.events, exact: true });
  }
}

/**
 * `POST /events` (§ 6.5, RN016); without `status` the API uses `OPEN`, without `profile_id` the
 * main profile. A refusal of the profile chosen reloads the profiles (#144).
 */
export function useCreateEvent() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: EventCreateInput) => createEvent(api, input),
    onSuccess: (saved) => {
      applyConfirmedEventWrite(queryClient, saved.id, saved);
    },
    onError: (error, input) => {
      reloadProfilesOnEventRefusal(queryClient, error, profileIdOf(input));
    },
  });
}

export interface UpdateEventVariables {
  id: string;
  input: EventUpdateInput;
}

/**
 * `PUT /events/{id}` (§ 6.5, RN016): name, status and profile; a closed event may be reopened.
 * Without `status` the API keeps the stored one (the edit form, when the status was not changed,
 * #212); without `name`, the stored name ("Encerrar" / "Reabrir", which send only the status,
 * #221); without `profile_id`, the stored profile (#144). A refusal of the profile chosen reloads
 * the profiles; the 409 of a change of profile in an event with exams reloads the events.
 */
export function useUpdateEvent() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: UpdateEventVariables) => updateEvent(api, id, input),
    onSuccess: (saved) => {
      applyConfirmedEventWrite(queryClient, saved.id, saved, { edited: true });
    },
    onError: (error, { id, input }) => {
      reloadEventsOnConflict(queryClient, id, error);
      reloadProfilesOnEventRefusal(queryClient, error, profileIdOf(input));
    },
  });
}

/** The 409s of `POST /events/{id}/close` after which a new try cannot work (#211). */
export const MSG_IN_PROGRESS_LIST_CHANGED =
  'A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar.';
export const MSG_EVENT_ALREADY_CLOSED = 'O evento já está encerrado.';

/**
 * A refusal of `POST /events/{id}/close` that says the situation changed (#211): the list of
 * exams in progress is no longer the one sent (409 "A lista … mudou"), the event is already
 * closed (409) or gone (404), or the API refuses the list itself (400, as more than 33). Sending
 * the same list again cannot work: the window shows the message and only "Fechar", and the lists
 * reload. The other refusals (409 "Outra alteração está em andamento. Tente de novo.", 503, the
 * network) may be sent again.
 */
export function isClosingRemovalOutdated(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 404 || error.status === 400) return true;
  return (
    error.status === 409 &&
    (error.message === MSG_IN_PROGRESS_LIST_CHANGED || error.message === MSG_EVENT_ALREADY_CLOSED)
  );
}

export interface CloseEventRemovingVariables {
  id: string;
  input: CloseEventInput;
}

/**
 * `POST /events/{id}/close` (§ 6.5, RN016, RN020, #211): closes the event removing the attendances
 * of the list. On the 200, the closed event is recorded and laid over the events list (as a
 * `PUT` that closes it); the removed exams leave the cached list of the event and their cached
 * sheets are forgotten, so the exam day shows those students as before the attendance at once;
 * then the events, the event's exams (with its sheets), the students (free again, RN005) and the
 * list with the marks reload. A refusal that says the situation changed
 * (`isClosingRemovalOutdated`) reloads the same lists, so the window opened again shows the new
 * list; an event that no longer exists is recorded as gone.
 */
export function useCloseEventRemoving() {
  const api = useApi();
  const queryClient = useQueryClient();
  /** The students and the list with the marks (the event's exams: by the caller). */
  const reloadStudents = (id: string) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.eventExamsWithMarks(id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.allStudents });
  };
  return useMutation({
    mutationFn: ({ id, input }: CloseEventRemovingVariables) => closeEventRemoving(api, id, input),
    onSuccess: ({ event }, { id, input }) => {
      const removed = input.remove_attendance_of;
      const examIds = new Set(removed.map((attendance) => attendance.exam_id));
      queryClient.setQueryData<ExamView[]>(queryKeys.eventExams(id), (current) =>
        current?.filter((exam) => !examIds.has(exam.id)),
      );
      for (const { student_id: studentId } of removed) {
        queryClient.removeQueries({ queryKey: queryKeys.examSheet(id, studentId), exact: true });
        void queryClient.invalidateQueries({ queryKey: queryKeys.student(studentId) });
      }
      // Also reloads the event's exams and the sheets under them (`edited`).
      applyConfirmedEventWrite(queryClient, event.id, event, { edited: true });
      reloadStudents(id);
    },
    onError: (error, { id }) => {
      if (!isClosingRemovalOutdated(error)) return;
      if (isEventNotFound(error)) {
        applyConfirmedEventWrite(queryClient, id, null);
      } else {
        // Exact: `['events']` is also the prefix of the event exams and the exam sheets.
        void queryClient.invalidateQueries({ queryKey: queryKeys.events, exact: true });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.eventExams(id) });
      reloadStudents(id);
    },
  });
}

/** `DELETE /events/{id}` (§ 6.5); 409 "Evento possui exames registrados" (RN016). */
export function useDeleteEvent() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteEvent(api, id),
    onSuccess: (_result, id) => {
      applyConfirmedEventWrite(queryClient, id, null);
    },
    onError: (error, id) => {
      reloadEventsOnConflict(queryClient, id, error);
    },
  });
}

export { compareEvents, eventHasExams };

/**
 * `POST /requirements` (§ 6.5, RN017), in the profile of `input.profile_id` (#144). A refusal
 * about the profile (gone, copying, being deleted) reloads the profiles.
 */
export function useCreateRequirement() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RequirementInput) => createRequirement(api, input),
    onSuccess: (saved) => {
      applyConfirmedWrite(queryClient, saved.id, saved);
    },
    onError: (error, input) => {
      reloadProfilesOnRefusal(queryClient, error, profileIdOf(input));
    },
  });
}

export interface UpdateRequirementVariables {
  id: string;
  input: RequirementInput;
}

/**
 * `PUT /requirements/{id}` (§ 6.5, RN017). 409 when the item has answers and the belt or
 * the kind changes; the message of the API is shown as is.
 */
export function useUpdateRequirement() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: UpdateRequirementVariables) => updateRequirement(api, id, input),
    onSuccess: (saved) => {
      applyConfirmedWrite(queryClient, saved.id, saved);
    },
    onError: (error, { id }) => {
      reloadOnConflict(queryClient, id, error);
      reloadProfilesOnRefusal(queryClient, error, undefined);
    },
  });
}

/** `DELETE /requirements/{id}` (§ 6.5); 409 when an exam has an answer for the item. */
export function useDeleteRequirement() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteRequirement(api, id),
    onSuccess: (_result, id) => {
      applyConfirmedWrite(queryClient, id, null);
    },
    onError: (error, id) => {
      reloadOnConflict(queryClient, id, error);
      reloadProfilesOnRefusal(queryClient, error, undefined);
    },
  });
}
