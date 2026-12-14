/**
 * `has_exams` in the overlay of the recent event writes (#144, step 4d-1). An event write does
 * not write `has_exams` (the attendances change it), so the overlay takes it from the write or the
 * read, whichever says the event has exams: a newer read after an attendance is not hidden by the
 * older answer of the write, and in doubt the profile shows read only (the API refuses a change
 * anyway). The name, the status and the profile are still the write's: a late read never takes
 * them back (#212, #221). An attendance confirmed or removed in the session corrects the recorded
 * write (`recordEventExamsChange`).
 */
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import {
  eventHasExams,
  overlayRecentEventWrites,
  recordEventExamsChange,
  recordEventWrite,
} from '../../../src/api/recentEventWrites';
import { RECENT_WRITE_WINDOW_MS } from '../../../src/api/recentWrites';
import type { ExamEvent } from '../../../src/api/types';
import { makeEvent } from './helpers';

const T0 = 1_800_000_000_000;

function only(events: readonly ExamEvent[]): ExamEvent {
  const [event] = events;
  if (events.length !== 1 || !event) throw new Error('esperava um evento');
  return event;
}

describe('eventHasExams', () => {
  it('rn016 is true only when the API said so; absent (an API before step 4d-1) is false', () => {
    expect(eventHasExams(makeEvent('a', { has_exams: true }))).toBe(true);
    expect(eventHasExams(makeEvent('a', { has_exams: false }))).toBe(false);
    expect(eventHasExams(makeEvent('a'))).toBe(false);
  });
});

describe('overlayRecentEventWrites and has_exams', () => {
  it('rn016 a read with exams is not hidden by an older write without them; the rest is the write', () => {
    const queryClient = new QueryClient();
    const saved = makeEvent('nov', {
      name: 'Renomeado',
      status: 'CLOSED',
      profile_id: 'sensei',
      has_exams: false,
    });
    recordEventWrite(queryClient, 'nov', saved, T0);
    const read = makeEvent('nov', {
      name: 'Nome antigo',
      status: 'OPEN',
      profile_id: 'main',
      has_exams: true,
    });
    expect(only(overlayRecentEventWrites(queryClient, [read], T0 + 1))).toEqual({
      ...saved,
      has_exams: true,
    });
  });

  it('rn016 in doubt the event keeps its exams: a read without them does not undo a write with them', () => {
    const queryClient = new QueryClient();
    const saved = makeEvent('nov', { name: 'Com exames', has_exams: true });
    recordEventWrite(queryClient, 'nov', saved, T0);
    const read = makeEvent('nov', { name: 'Velho', has_exams: false });
    expect(only(overlayRecentEventWrites(queryClient, [read], T0 + 1))).toBe(saved);
    // Once the write is no longer recent, the read alone decides.
    expect(only(overlayRecentEventWrites(queryClient, [read], T0 + RECENT_WRITE_WINDOW_MS))).toBe(
      read,
    );
  });

  it('keeps the write as it is when neither says the event has exams, the field absent included', () => {
    const queryClient = new QueryClient();
    const saved = makeEvent('nov', { name: 'Sem o campo' });
    recordEventWrite(queryClient, 'nov', saved, T0);
    const withoutField = only(overlayRecentEventWrites(queryClient, [makeEvent('nov')], T0 + 1));
    expect(withoutField).toBe(saved);
    expect(withoutField).not.toHaveProperty('has_exams');
    expect(
      only(overlayRecentEventWrites(queryClient, [makeEvent('nov', { has_exams: false })], T0 + 1)),
    ).toBe(saved);
    // A write without the field over a read with exams (an API deployed in between).
    expect(
      only(overlayRecentEventWrites(queryClient, [makeEvent('nov', { has_exams: true })], T0 + 1)),
    ).toEqual({ ...saved, has_exams: true });
  });

  it('a created event the read does not have yet enters as written; a deleted one stays out', () => {
    const queryClient = new QueryClient();
    const created = makeEvent('jun', { exam_date: '2027-06-12', has_exams: false });
    recordEventWrite(queryClient, 'jun', created, T0);
    recordEventWrite(queryClient, 'nov', null, T0);
    expect(
      overlayRecentEventWrites(queryClient, [makeEvent('nov', { has_exams: true })], T0 + 1),
    ).toEqual([created]);
  });
});

describe('recordEventExamsChange', () => {
  it('rn005 an attendance confirmed gives the recorded write exams, over a late read without them', () => {
    const queryClient = new QueryClient();
    const saved = makeEvent('nov', { name: 'Renomeado', has_exams: false });
    recordEventWrite(queryClient, 'nov', saved, T0);
    recordEventExamsChange(queryClient, 'nov', true, T0 + 5);
    const late = makeEvent('nov', { name: 'Velho', has_exams: false });
    expect(only(overlayRecentEventWrites(queryClient, [late], T0 + 6))).toEqual({
      ...saved,
      has_exams: true,
    });
    // The window is the write's, not the attendance's.
    expect(only(overlayRecentEventWrites(queryClient, [late], T0 + RECENT_WRITE_WINDOW_MS))).toBe(
      late,
    );
  });

  it('rn020 an attendance removed lets the read say whether the event still has exams', () => {
    const queryClient = new QueryClient();
    const saved = makeEvent('nov', { name: 'Renomeado', status: 'CLOSED', has_exams: true });
    recordEventWrite(queryClient, 'nov', saved, T0);
    recordEventExamsChange(queryClient, 'nov', false, T0 + 5);
    const none = makeEvent('nov', { name: 'Velho', status: 'OPEN', has_exams: false });
    expect(only(overlayRecentEventWrites(queryClient, [none], T0 + 6))).toEqual({
      ...saved,
      has_exams: false,
    });
    const others = makeEvent('nov', { name: 'Velho', status: 'OPEN', has_exams: true });
    expect(only(overlayRecentEventWrites(queryClient, [others], T0 + 6))).toEqual(saved);
  });

  it('keeps nothing without a recorded write, nor for a deleted event or one no longer recent', () => {
    const queryClient = new QueryClient();
    recordEventExamsChange(queryClient, 'nov', true, T0);
    const read = makeEvent('nov', { has_exams: false });
    expect(only(overlayRecentEventWrites(queryClient, [read], T0 + 1))).toBe(read);

    recordEventWrite(queryClient, 'mar', null, T0);
    recordEventExamsChange(queryClient, 'mar', true, T0 + 1);
    expect(
      overlayRecentEventWrites(queryClient, [makeEvent('mar', { has_exams: true })], T0 + 2),
    ).toEqual([]);

    recordEventWrite(queryClient, 'jun', makeEvent('jun', { has_exams: false }), T0);
    recordEventExamsChange(queryClient, 'jun', true, T0 + RECENT_WRITE_WINDOW_MS);
    const jun = makeEvent('jun', { has_exams: false });
    expect(only(overlayRecentEventWrites(queryClient, [jun], T0 + RECENT_WRITE_WINDOW_MS))).toBe(
      jun,
    );
  });

  it('a newer write of the event replaces the correction', () => {
    const queryClient = new QueryClient();
    recordEventWrite(queryClient, 'nov', makeEvent('nov', { has_exams: false }), T0);
    recordEventExamsChange(queryClient, 'nov', true, T0 + 1);
    const newer = makeEvent('nov', { name: 'Mais novo', has_exams: false });
    recordEventWrite(queryClient, 'nov', newer, T0 + 2);
    expect(
      only(overlayRecentEventWrites(queryClient, [makeEvent('nov', { has_exams: false })], T0 + 3)),
    ).toBe(newer);
  });
});
