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
 */
import type { QueryClient } from '@tanstack/react-query';

import { foldText } from '../lib/text';
import type { RequirementProfile } from './types';

/** How long after its creation a 404 of a profile created by this session is taken as passing. */
export const CREATED_PROFILE_GRACE_MS = 10_000;
/** The wait before each new read of a profile just created that answered 404. */
export const CREATED_PROFILE_RETRY_MS = 1000;
/** New reads, at most, of a profile just created that keeps answering 404 (about 5 s). */
export const CREATED_PROFILE_RETRIES = 5;
/** The second read of the items of a profile, after the end of its copy (~2 s). */
export const COPY_END_SECOND_READ_MS = 2000;

interface SessionLog {
  /** id → when the session created it (`Date.now()`). */
  created: Map<string, number>;
  /** id → when the session saw its copy end (`Date.now()`). */
  copyEnds: Map<string, number>;
  /** Query hash of a requirements list → when its last read that worked started. */
  listReads: Map<string, number>;
}

const sessions = new WeakMap<QueryClient, SessionLog>();

function logOf(queryClient: QueryClient): SessionLog {
  let log = sessions.get(queryClient);
  if (!log) {
    log = { created: new Map(), copyEnds: new Map(), listReads: new Map() };
    sessions.set(queryClient, log);
  }
  return log;
}

/** The API answered 202 for this new profile (`POST /requirement-profiles`). */
export function recordCreatedProfile(queryClient: QueryClient, id: string): void {
  logOf(queryClient).created.set(id, Date.now());
}

/** Whether the session created this profile less than `CREATED_PROFILE_GRACE_MS` ago. */
export function isRecentlyCreated(queryClient: QueryClient, id: string): boolean {
  const at = sessions.get(queryClient)?.created.get(id);
  return at !== undefined && Date.now() - at < CREATED_PROFILE_GRACE_MS;
}

/** The session saw the copy of this profile end (a read of it no longer `COPYING`). */
export function recordCopyEnd(queryClient: QueryClient, id: string): void {
  logOf(queryClient).copyEnds.set(id, Date.now());
}

/** When the session saw the copy of this profile end, if it did. */
function copyEndedAt(queryClient: QueryClient, id: string): number | undefined {
  return sessions.get(queryClient)?.copyEnds.get(id);
}

/** A read of a requirements list (`queryHash`) that started at `startedAt` worked. */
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

/** Drops what the session did and saw of the profiles (end of session). */
export function forgetRecentProfiles(queryClient: QueryClient): void {
  sessions.delete(queryClient);
}

/** Order of the API: the main profile first, then by name without case and accents, then id. */
function compareProfiles(a: RequirementProfile, b: RequirementProfile): number {
  if (a.is_main !== b.is_main) return a.is_main ? -1 : 1;
  const folded = foldText(a.name).localeCompare(foldText(b.name), 'pt-BR');
  if (folded !== 0) return folded;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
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
