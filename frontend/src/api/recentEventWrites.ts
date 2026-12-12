/**
 * Recent writes of exam events confirmed by the API, laid over every `GET /events`.
 *
 * `GET /events` is a `Scan` of the `Events` table without `ConsistentRead`
 * (`repository/events.py`), so right after a create, an edit or a deletion it may still
 * answer the list from before it. Every list that reaches the cache goes through
 * `overlayRecentEventWrites`; the record lives in `recentWrites` (per `QueryClient`, for
 * `RECENT_WRITE_WINDOW_MS`, dropped at the end of the session).
 *
 * `has_exams` (#144, step 4d-1) is not something an event write writes: the attendances change it
 * (RN005, RN020), and the answer of a write only says how it was when the API read the event. So
 * the overlay never takes it from the write alone (`savedOverRead`), and an attendance confirmed or
 * removed in the session corrects the recorded write (`recordEventExamsChange`).
 */
import type { QueryClient } from '@tanstack/react-query';

import { liveRecentWrites, recordRecentWrite } from './recentWrites';
import type { ExamEvent } from './types';

/**
 * Whether the event has exams, as the API last said (#144, step 4d-1): absent (an API from before
 * step 4d-1) is `false`, and the API still refuses a change of profile when it must (409).
 */
export function eventHasExams(event: Pick<ExamEvent, 'has_exams'>): boolean {
  return event.has_exams === true;
}

/** Keeps a write confirmed by the API: the saved event, or `null` when it no longer exists. */
export function recordEventWrite(
  queryClient: QueryClient,
  id: string,
  saved: ExamEvent | null,
  now: number = Date.now(),
): void {
  recordRecentWrite(queryClient, 'events', id, saved, now);
}

/**
 * An attendance confirmed (`hasExams` `true`: the event has an exam now) or removed (`false`: the
 * event may still have others) in the event, confirmed by the API. The recorded write of the event,
 * if any, takes it as its `has_exams`, keeping its time (the window does not grow): after a
 * confirmation the event shows exams even if a late read still has none; after a removal the read
 * says whether it has others. Without a recorded write nothing is kept: the reads decide. The name,
 * the status and the profile of the write are not touched (#212, #221).
 */
export function recordEventExamsChange(
  queryClient: QueryClient,
  id: string,
  hasExams: boolean,
  now: number = Date.now(),
): void {
  const writes = liveRecentWrites(queryClient, 'events', now);
  const write = writes.get(id);
  if (!write?.saved || write.saved.has_exams === hasExams) return;
  writes.set(id, {
    saved: { ...write.saved, has_exams: hasExams },
    confirmedAt: write.confirmedAt,
  });
}

/**
 * The order of `GET /events` (`sort_events` in the backend): the most recent `exam_date`
 * first, then the newest created, then the id, so the order is stable.
 */
export function compareEvents(a: ExamEvent, b: ExamEvent): number {
  const keys: readonly (readonly [string, string])[] = [
    [a.exam_date, b.exam_date],
    [a.created_at, b.created_at],
    [a.id, b.id],
  ];
  for (const [left, right] of keys) {
    if (left !== right) return left < right ? 1 : -1;
  }
  return 0;
}

/**
 * A saved event laid over the read one. The write wins in what it wrote (the name, the status and
 * the profile: a late read never takes them back, #212, #221), but `has_exams` is the write's or
 * the read's, whichever says the event has exams: a read after an attendance confirmed elsewhere is
 * not hidden by the older answer of the write. In doubt the event shows exams (the profile read
 * only, at most for the window of the write); the read alone decides once the write is no longer
 * recent, or after the session removed an attendance (`recordEventExamsChange`).
 */
function savedOverRead(saved: ExamEvent, read: ExamEvent): ExamEvent {
  if (eventHasExams(saved) || !eventHasExams(read)) return saved;
  return { ...saved, has_exams: true };
}

/**
 * The events list with the recent writes laid over it: deleted ids leave, saved events
 * replace the read ones (`savedOverRead`) or enter when the read does not have them yet, and the
 * list is put in the API order (`compareEvents`).
 */
export function overlayRecentEventWrites(
  queryClient: QueryClient,
  items: readonly ExamEvent[],
  now: number = Date.now(),
): ExamEvent[] {
  const writes = liveRecentWrites(queryClient, 'events', now);
  const result: ExamEvent[] = [];
  for (const item of items) {
    const write = writes.get(item.id);
    if (!write) result.push(item);
    else if (write.saved) result.push(savedOverRead(write.saved, item));
  }
  const present = new Set(result.map((item) => item.id));
  for (const [id, write] of writes) {
    if (write.saved && !present.has(id)) result.push(write.saved);
  }
  return result.sort(compareEvents);
}
