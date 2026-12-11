/**
 * What the session did or saw of the requirement profiles a moment ago (#144), per `QueryClient`
 * (a session's cache, as `readyProfiles`), dropped at the end of the session
 * (`forgetRecentProfiles`).
 *
 * - **The profiles it created** (`POST /requirement-profiles`) and when. The API reads the
 *   profiles with a consistent read, so a profile it answered 202 for is found at once
 *   (`backend/README.md`, "Leitura consistente nas leituras por chave"). Still, for a few seconds
 *   after the creation, a 404 of the new profile is taken as passing and the read goes again
 *   (`CREATED_PROFILE_RETRIES` times, `CREATED_PROFILE_RETRY_MS` apart), and a list of profiles
 *   without it keeps it (a list read before the 202 that lands after it), before the screen takes
 *   it as gone. A real deletion of a profile that new cannot end that soon: the API takes a
 *   deleted profile out of the list only after its items are gone and 20 s more.
 * - **When the copy of a profile was seen ending** (`COPYING` → ready). The items of a profile
 *   are read through an index that is only eventually consistent (`by_profile_belt`): the last
 *   items copied may still be missing from a list read right after the end. A list of that
 *   profile whose read started less than `COPY_END_SECOND_READ_MS` after the end is read once
 *   more, that long after it landed (`useRequirements`); the start of each list read is kept
 *   for that (by the query hash of the list).
 * - **The copies it resumed** (`POST /requirement-profiles/{id}/copy`): when the 202 came, and
 *   the profile in it. The resume writes a new sign of life, so the copy does not look stalled
 *   again for 15 minutes (`backend/README.md`, "A cópia em segundo plano"). A read of the
 *   profiles that started before that 202 (the list, reloaded when the window gets the focus
 *   back, or the reread of the profile) and shows the copy stalled was read on the server before
 *   the resume: it never takes the profile back to "Cópia parada" (`settleResumedCopy`).
 * - **The profiles it renamed** (`PUT /requirement-profiles/{id}`): when the 200 came, and the
 *   name in it. A read of the profiles that started before that 200 (the list, the reread of a
 *   profile copying, the answer of a resume) may have been read on the server before the rename:
 *   it never takes the old name back to the screen (`settleRenamedProfile`). A read that started
 *   after the 200 goes in as read (another examiner may have renamed it again).
 * - **The deletions it asked for** (`DELETE /requirement-profiles/{id}`, #144, step 4c-2): when
 *   the last 202 came (the deletion started, or resumed by "Retomar exclusão"), and the profile in
 *   it, `DELETING`. The API answers 202 only once the deletion is confirmed, and a confirmed
 *   deletion is never cancelled (`backend/README.md`, "Excluir um perfil de requisitos"). A read
 *   of the profiles that started before that 202 (or at the same moment) was read on the server
 *   before it: it never takes the profile out of `DELETING`, nor back to "Exclusão parada" after
 *   a resume (`settleDeletedProfile`); the profile stays as the screen has it. A read that
 *   started after the 202 goes in as read, and a 404 always counts (the profile is gone). The
 *   404 of "Retomar exclusão" (the deletion ended meanwhile) is recorded too: either way the
 *   screen says the profile was deleted, as asked, and not that someone else deleted it
 *   (`deletionOf`). A profile created a moment ago and then deleted is no longer read again on a
 *   404 (`isRecentlyCreated`).
 *
 * Every moment here (the records and the start of the reads compared with them) comes from one
 * clock, `profileClock`: the monotonic `performance.now()`, never `Date.now()`. A change of the
 * system clock moves `Date.now()` back or ahead: a read started before a resume would look later
 * than it (and bring "Cópia parada" back), or a real stop would look older than the resume.
 */
import type { QueryClient } from '@tanstack/react-query';

import { compareByName } from '../lib/text';
import type { RequirementProfile } from './types';

/** How long after its creation a 404 of a profile created by this session is taken as passing. */
export const CREATED_PROFILE_GRACE_MS = 10_000;
/** The wait before each new read of a profile just created that answered 404. */
export const CREATED_PROFILE_RETRY_MS = 1000;
/** New reads, at most, of a profile just created that keeps answering 404 (about 5 s). */
export const CREATED_PROFILE_RETRIES = 5;
/** The second read of the items of a profile, after the end of its copy (~2 s). */
export const COPY_END_SECOND_READ_MS = 2000;

/**
 * The clock of every moment of this module, in ms: monotonic (a change of the system clock does
 * not move it), counted from the page load. Only its moments are compared with one another, never
 * with `Date.now()`. The tests that move it fake `performance` (`vi.useFakeTimers`).
 */
export function profileClock(): number {
  return performance.now();
}

interface SessionLog {
  /** id → when the session created it (`profileClock`). */
  created: Map<string, number>;
  /** id → when the session saw its copy end (`profileClock`). */
  copyEnds: Map<string, number>;
  /** Query hash of a requirements list → when its last read that worked started (`profileClock`). */
  listReads: Map<string, number>;
  /** id → the last resume of its copy: when the 202 came (`profileClock`) and the profile in it. */
  resumes: Map<string, { at: number; profile: RequirementProfile }>;
  /** id → the last rename: when the 200 came (`profileClock`) and the name in it. */
  renames: Map<string, { at: number; name: string }>;
  /**
   * id → the last 202 of its deletion (started or resumed), or the 404 of a resume: when
   * (`profileClock`) and the profile as the screen had it then.
   */
  deletions: Map<string, { at: number; profile: RequirementProfile }>;
}

const sessions = new WeakMap<QueryClient, SessionLog>();

function logOf(queryClient: QueryClient): SessionLog {
  let log = sessions.get(queryClient);
  if (!log) {
    log = {
      created: new Map(),
      copyEnds: new Map(),
      listReads: new Map(),
      resumes: new Map(),
      renames: new Map(),
      deletions: new Map(),
    };
    sessions.set(queryClient, log);
  }
  return log;
}

/** The API answered 202 for this new profile (`POST /requirement-profiles`). */
export function recordCreatedProfile(queryClient: QueryClient, id: string): void {
  logOf(queryClient).created.set(id, profileClock());
}

/** Whether the session created this profile less than `CREATED_PROFILE_GRACE_MS` ago. */
export function isRecentlyCreated(queryClient: QueryClient, id: string): boolean {
  const at = sessions.get(queryClient)?.created.get(id);
  return at !== undefined && profileClock() - at < CREATED_PROFILE_GRACE_MS;
}

/** The session saw the copy of this profile end (a read of it no longer `COPYING`). */
export function recordCopyEnd(queryClient: QueryClient, id: string): void {
  logOf(queryClient).copyEnds.set(id, profileClock());
}

/** When the session saw the copy of this profile end, if it did. */
function copyEndedAt(queryClient: QueryClient, id: string): number | undefined {
  return sessions.get(queryClient)?.copyEnds.get(id);
}

/**
 * A read of a requirements list (`queryHash`) that started at `startedAt` (`profileClock`)
 * worked.
 */
export function recordListRead(queryClient: QueryClient, queryHash: string, startedAt: number) {
  logOf(queryClient).listReads.set(queryHash, startedAt);
}

/** When the last read of this requirements list that worked started, if one did. */
function listReadStartedAt(queryClient: QueryClient, queryHash: string): number | undefined {
  return sessions.get(queryClient)?.listReads.get(queryHash);
}

/**
 * Whether a requirements list of this profile (`queryHash`) is to be read once more: its last
 * read started less than `COPY_END_SECOND_READ_MS` after the session saw the copy end.
 */
export function needsSecondRead(
  queryClient: QueryClient,
  profileId: string,
  queryHash: string,
): boolean {
  const endedAt = copyEndedAt(queryClient, profileId);
  const startedAt = listReadStartedAt(queryClient, queryHash);
  if (endedAt === undefined || startedAt === undefined) return false;
  return startedAt < endedAt + COPY_END_SECOND_READ_MS;
}

/**
 * The API answered 202 for the resume of this profile's copy (`POST
 * /requirement-profiles/{id}/copy`), with `profile` copying again.
 */
export function recordResumedCopy(queryClient: QueryClient, profile: RequirementProfile): void {
  logOf(queryClient).resumes.set(profile.id, { at: profileClock(), profile });
}

/**
 * A profile read (`read`, from a request that started at `startedAt`, by `profileClock`), as it
 * may go to the cache after this session resumed its copy. A read that started before the 202
 * of the last resume (or at the same moment) and shows the copy stalled was read on the
 * server before the resume, which wrote a new sign of life: the profile stays as the cache has
 * it (`cached`, the list of profiles as it is when the read lands) or, when the cache no longer
 * has it, as the 202 brought it. Any other read goes in as read: one that started after the 202,
 * or one that shows the copy going on, ended or the profile being deleted.
 */
export function settleResumedCopy(
  queryClient: QueryClient,
  read: RequirementProfile,
  cached: readonly RequirementProfile[] | undefined,
  startedAt: number,
): RequirementProfile {
  if (read.status !== 'COPYING' || !read.copy_stalled) return read;
  const resume = sessions.get(queryClient)?.resumes.get(read.id);
  if (resume === undefined || startedAt > resume.at) return read;
  return cached?.find((item) => item.id === read.id) ?? resume.profile;
}

/**
 * The API answered 200 for the rename of this profile (`PUT /requirement-profiles/{id}`), with
 * `profile` under its new name. A resume recorded before keeps the new name too: it may stand in
 * for a late read (`settleResumedCopy`).
 */
export function recordRenamedProfile(queryClient: QueryClient, profile: RequirementProfile): void {
  const log = logOf(queryClient);
  log.renames.set(profile.id, { at: profileClock(), name: profile.name });
  const resume = log.resumes.get(profile.id);
  if (resume) {
    log.resumes.set(profile.id, { ...resume, profile: { ...resume.profile, name: profile.name } });
  }
}

/**
 * A profile read (`read`, from a request that started at `startedAt`, by `profileClock`), as it
 * may go to the cache after this session renamed it. A read that started before the 200 of the
 * last rename (or at the same moment) may have been read on the server before it: it keeps the
 * name of the 200, with the rest as read (the progress of a copy, its status). Any other read goes
 * in as read: one that started after the 200 has the name the API has now.
 */
export function settleRenamedProfile(
  queryClient: QueryClient,
  read: RequirementProfile,
  startedAt: number,
): RequirementProfile {
  const rename = sessions.get(queryClient)?.renames.get(read.id);
  if (rename === undefined || startedAt > rename.at || read.name === rename.name) return read;
  return { ...read, name: rename.name };
}

/**
 * The deletion of this profile is the session's (#144, step 4c-2): the API answered 202 for its
 * `DELETE` (started or resumed, `profile` in `DELETING`), or 404 for "Retomar exclusão" (it ended
 * meanwhile; `profile` as the screen had it). From now on a 404 of it is the end the session
 * asked for, not a passing one of a profile just created.
 */
export function recordDeletion(queryClient: QueryClient, profile: RequirementProfile): void {
  const log = logOf(queryClient);
  log.deletions.set(profile.id, { at: profileClock(), profile });
  log.created.delete(profile.id);
}

/**
 * The profile whose deletion this session asked for (see `recordDeletion`), as recorded then;
 * `undefined` when it did not.
 */
export function deletionOf(queryClient: QueryClient, id: string): RequirementProfile | undefined {
  return sessions.get(queryClient)?.deletions.get(id)?.profile;
}

/**
 * A profile read (`read`, from a request that started at `startedAt`, by `profileClock`), as it
 * may go to the cache after this session got a 202 for its deletion. A read that started before
 * the last 202 (or at the same moment) was read on the server before it: the profile stays as
 * the cache has it, `DELETING` (`cached`, the list of profiles as it is when the read lands), or,
 * when the cache does not have it so, as the 202 brought it. So a late read never takes it out of
 * `DELETING` (the deletion is confirmed and never cancelled), nor back to "Exclusão parada"
 * after "Retomar exclusão". Any other read goes in as read: one that started after the 202.
 */
export function settleDeletedProfile(
  queryClient: QueryClient,
  read: RequirementProfile,
  cached: readonly RequirementProfile[] | undefined,
  startedAt: number,
): RequirementProfile {
  const deletion = sessions.get(queryClient)?.deletions.get(read.id);
  if (deletion === undefined || startedAt > deletion.at) return read;
  const current = cached?.find((item) => item.id === read.id);
  return current?.status === 'DELETING' ? current : deletion.profile;
}

/** Drops what the session did and saw of the profiles (end of session). */
export function forgetRecentProfiles(queryClient: QueryClient): void {
  sessions.delete(queryClient);
}

/**
 * Order of the API (`sorted_profiles`): the main profile first, then `name_sort_key` (the name
 * without case and accents, the name as written, the id, by code point; `compareByName`).
 */
function compareProfiles(a: RequirementProfile, b: RequirementProfile): number {
  if (a.is_main !== b.is_main) return a.is_main ? -1 : 1;
  return compareByName(a, b);
}

/**
 * The list with `profile` in it: in its place when the list has it, else where the API would put
 * it (the main profile first, then by name). The order of the rest is kept as it came.
 */
export function withProfile(
  list: readonly RequirementProfile[],
  profile: RequirementProfile,
): RequirementProfile[] {
  if (list.some((item) => item.id === profile.id)) {
    return list.map((item) => (item.id === profile.id ? profile : item));
  }
  const index = list.findIndex((item) => compareProfiles(profile, item) < 0);
  if (index === -1) return [...list, profile];
  return [...list.slice(0, index), profile, ...list.slice(index)];
}

/**
 * The list with `profile` in the place of the one with its id: where it was, when the name is the
 * same; else where the API would list it under its new name (the order of the rest is kept). A
 * list without it stays as it is: a profile gone from the screen is not brought back.
 */
export function withProfileUpdate(
  list: readonly RequirementProfile[],
  profile: RequirementProfile,
): RequirementProfile[] {
  const current = list.find((item) => item.id === profile.id);
  if (current === undefined) return [...list];
  if (current.name === profile.name) return withProfile(list, profile);
  return withProfile(
    list.filter((item) => item.id !== profile.id),
    profile,
  );
}

/**
 * A list of profiles read from the API (`listed`, in its order) once settled (`settled`, the same
 * profiles in the same places): a profile whose name the screen keeps (a rename of this session
 * that the read predates) moves to where the API would list it under that name.
 */
export function placeRenamed(
  listed: readonly RequirementProfile[],
  settled: readonly RequirementProfile[],
): RequirementProfile[] {
  const moved = settled.filter((profile, index) => profile.name !== listed[index]?.name);
  if (moved.length === 0) return [...settled];
  const movedIds = new Set(moved.map((profile) => profile.id));
  return moved.reduce(
    (list, profile) => withProfile(list, profile),
    settled.filter((profile) => !movedIds.has(profile.id)),
  );
}

/**
 * A list of profiles read from the API, with the profiles this session created a moment ago that
 * it lacks, as the cache has them (`cached`): such a list was read before the creation and
 * landed after it. A profile the cache no longer has stays out.
 */
export function keepRecentlyCreated(
  queryClient: QueryClient,
  read: readonly RequirementProfile[],
  cached: readonly RequirementProfile[] | undefined,
): RequirementProfile[] {
  let list = [...read];
  for (const profile of cached ?? []) {
    if (!isRecentlyCreated(queryClient, profile.id)) continue;
    if (list.some((item) => item.id === profile.id)) continue;
    list = withProfile(list, profile);
  }
  return list;
}

/**
 * Resolves `true` after `ms`, or `false` at once when `signal` aborts (the read was cancelled:
 * the screen left, or another read took its place), so nothing is read afterwards. The tests
 * replace it (`tests/setup.ts`), as the waits of the marks.
 */
export function waitBeforeProfileRead(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
