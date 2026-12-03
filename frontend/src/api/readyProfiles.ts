/**
 * The requirement profiles the session has seen ready (#144), laid over every read of the
 * profiles: the list (`GET /requirement-profiles`) and the reread of one profile while it copies
 * (`GET /requirement-profiles/{id}`).
 *
 * A profile that is `READY` never goes back to `COPYING` (`backend/README.md`, "Perfis de
 * requisitos"), and a profile id is never reused. But the list and the reread may be on their way
 * at the same time, and the copy may end on the server between the two reads: the older answer,
 * still `COPYING`, may land last. It never takes back a profile the session has seen ready; that
 * profile stays as the cache has it (`READY`, or `DELETING` after it). Every other change goes in
 * as read: the progress of a copy, `READY` → `DELETING`, `DELETING` back to the status it had
 * before (a profile never seen ready may go back to `COPYING`), the other fields and new profiles.
 * A profile the API no longer has (404) leaves the cache elsewhere (`forgetRequirementProfile`).
 *
 * The record is per `QueryClient` (a session's cache), never module-wide, and is dropped at the
 * end of the session (`forgetReadyProfiles`).
 */
import type { QueryClient } from '@tanstack/react-query';

import type { RequirementProfile } from './types';

/** id → the profile as it last went to the cache, once seen ready. */
type ReadyLog = Map<string, RequirementProfile>;

const sessions = new WeakMap<QueryClient, ReadyLog>();

function logOf(queryClient: QueryClient): ReadyLog {
  let log = sessions.get(queryClient);
  if (!log) {
    log = new Map();
    sessions.set(queryClient, log);
  }
  return log;
}

/**
 * A profile read, as it may go to the cache: seen ready but read still `COPYING` (a late answer),
 * it keeps what the cache has (`cached`, the list of profiles as it is when the read lands) or,
 * when the cache no longer has it, how it last went there. A profile ready, or seen ready before,
 * is recorded as it goes.
 */
export function settleProfileRead(
  queryClient: QueryClient,
  read: RequirementProfile,
  cached: readonly RequirementProfile[] | undefined,
): RequirementProfile {
  const log = logOf(queryClient);
  const seen = log.get(read.id);
  let settled = read;
  if (seen && read.status === 'COPYING') {
    const current = cached?.find((item) => item.id === read.id);
    settled = current && current.status !== 'COPYING' ? current : seen;
  }
  if (seen || settled.status === 'READY') log.set(settled.id, settled);
  return settled;
}

/** The profiles of a list read, in the order read, each one as `settleProfileRead` says. */
export function settleProfileReads(
  queryClient: QueryClient,
  read: readonly RequirementProfile[],
  cached: readonly RequirementProfile[] | undefined,
): RequirementProfile[] {
  return read.map((profile) => settleProfileRead(queryClient, profile, cached));
}

/** Drops what the session has seen of the profiles (end of session). */
export function forgetReadyProfiles(queryClient: QueryClient): void {
  sessions.delete(queryClient);
}
