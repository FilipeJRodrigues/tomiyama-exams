/**
 * The data layer of the event's requirement profile (#144, step 4d-2a): `createEvent` and
 * `updateEvent` send `profile_id` only when the input has it; confirming or removing an attendance
 * reloads the events list, whose `has_exams` (step 4d-1) the attendances change, and the overlay of
 * a recent write of the event never hides a newer `has_exams` (`recentEventWrites`); a refusal of
 * the profile chosen reloads the profiles, and the 409 of the lock reloads the events.
 */
import { QueryClient } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError, createApiClient, type ApiClient } from '../../../src/api/client';
import {
  MSG_EVENT_PROFILE_COPYING,
  MSG_EVENT_PROFILE_DELETING,
  MSG_EVENT_PROFILE_LOCKED,
  MSG_PROFILE_NOT_FOUND,
  confirmAttendance,
  createEvent,
  isEventProfileLocked,
  isEventProfileUnusable,
  queryKeys,
  updateEvent,
  useConfirmAttendance,
  useCreateEvent,
  useEvents,
  useRemoveAttendance,
  useRequirementProfiles,
  useUpdateEvent,
} from '../../../src/api/queries';
import type { ExamEvent, RequirementProfile } from '../../../src/api/types';
import { AppProviders } from '../../../src/app/AppProviders';
import { createMockAuth } from '../../../src/auth/mockAuth';
import {
  MOCK_EVENT_IDS,
  MOCK_PROFILE_IDS,
  createMockDb,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';

const { open: OPEN, closed: CLOSED } = MOCK_EVENT_IDS;
const SENSEI = MOCK_PROFILE_IDS.ready;
const SUMMER = MOCK_PROFILE_IDS.copying;
const ANA = '7d0c6a52-1f0e-4f9b-9a51-0a1b2c3d4e01';
const EVENTS_URL = `${TEST_API_URL}/events`;

let db: MockDb;

beforeEach(() => {
  db = createMockDb({ requirementProfiles: true });
  server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
});

async function examinerAuth() {
  const auth = createMockAuth(null);
  await auth.signIn({ email: 'pessoa@example.com', password: 'senha-teste', role: 'examiner' });
  return auth;
}

/** Another examiner's client, straight to the simulated API (no cache of this session). */
async function otherExaminer(): Promise<ApiClient> {
  const auth = await examinerAuth();
  return createApiClient({ baseUrl: TEST_API_URL, getToken: () => auth.getIdToken() });
}

function newQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
}

async function wrapperFor(queryClient: QueryClient) {
  const auth = await examinerAuth();
  return ({ children }: { children: ReactNode }) => (
    <AppProviders auth={auth} apiUrl={TEST_API_URL} queryClient={queryClient}>
      {children}
    </AppProviders>
  );
}

/** The bodies of the writes to `/events` and `/events/{id}`, letting the mock answer. */
function recordEventBodies(): unknown[] {
  const bodies: unknown[] = [];
  const record = async ({ request }: { request: Request }) => {
    bodies.push(await request.clone().json());
    return undefined;
  };
  server.use(http.post(EVENTS_URL, record), http.put(`${EVENTS_URL}/:id`, record));
  return bodies;
}

/** How many `GET /events` reached the server. */
function countListReads(): { count: number } {
  const reads = { count: 0 };
  server.use(
    http.get(EVENTS_URL, () => {
      reads.count += 1;
      return undefined;
    }),
  );
  return reads;
}

/**
 * From now on, `GET /events` answers the list as it is now, while `late` holds (a `Scan` that is
 * still behind the writes).
 */
function lateListFromNow(): { late: boolean } {
  const state = { late: true };
  const frozen = db.events.map((event) => ({ ...event, profile_id: 'main', has_exams: false }));
  server.use(http.get(EVENTS_URL, () => (state.late ? HttpResponse.json(frozen) : undefined)));
  return state;
}

/** Waits for the reads of a list to end (the reload after a write, say). */
async function settled(queryClient: QueryClient, queryKey: readonly unknown[]) {
  await waitFor(() => {
    expect(queryClient.isFetching({ queryKey, exact: true })).toBe(0);
  });
}

function cachedEvent(queryClient: QueryClient, id: string): ExamEvent | undefined {
  return queryClient.getQueryData<ExamEvent[]>(queryKeys.events)?.find((event) => event.id === id);
}

function cachedProfileIds(queryClient: QueryClient): string[] | undefined {
  return queryClient
    .getQueryData<RequirementProfile[]>(queryKeys.requirementProfiles)
    ?.map((profile) => profile.id);
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('a requisição deveria falhar');
}

describe('createEvent and updateEvent with the profile (#144)', () => {
  it('rn016 send profile_id only when the input has it', async () => {
    const bodies = recordEventBodies();
    const api = await otherExaminer();
    await createEvent(api, { name: 'Sem perfil', exam_date: '2027-06-12' });
    await createEvent(api, { name: 'Com perfil', exam_date: '2027-06-13', profile_id: SENSEI });
    await updateEvent(api, OPEN, { name: 'Só o nome' });
    await updateEvent(api, OPEN, { profile_id: SENSEI });
    await updateEvent(api, OPEN, { status: 'CLOSED' });
    expect(bodies).toStrictEqual([
      { name: 'Sem perfil', exam_date: '2027-06-12' },
      { name: 'Com perfil', exam_date: '2027-06-13', profile_id: SENSEI },
      { name: 'Só o nome' },
      { profile_id: SENSEI },
      { status: 'CLOSED' },
    ]);
  });

  it('rn016 the refusals of the profile are told apart by message', async () => {
    const api = await otherExaminer();
    const valid = { name: 'Exame', exam_date: '2027-03-20' };
    const notFound = await failure(createEvent(api, { ...valid, profile_id: 'nao-existe' }));
    const copying = await failure(createEvent(api, { ...valid, profile_id: SUMMER }));
    const locked = await failure(updateEvent(api, CLOSED, { profile_id: SENSEI }));
    expect([notFound.message, copying.message, locked.message]).toEqual([
      MSG_PROFILE_NOT_FOUND,
      MSG_EVENT_PROFILE_COPYING,
      MSG_EVENT_PROFILE_LOCKED,
    ]);
    expect([notFound, copying, locked].map(isEventProfileUnusable)).toEqual([true, true, false]);
    expect([notFound, copying, locked].map(isEventProfileLocked)).toEqual([false, false, true]);
    expect(isEventProfileUnusable(new ApiError(409, MSG_EVENT_PROFILE_DELETING))).toBe(true);
    // The same text with another status is not the refusal.
    expect(isEventProfileLocked(new ApiError(400, MSG_EVENT_PROFILE_LOCKED))).toBe(false);
    expect(isEventProfileUnusable(new ApiError(400, MSG_EVENT_PROFILE_COPYING))).toBe(false);
    expect(isEventProfileUnusable(new Error(MSG_PROFILE_NOT_FOUND))).toBe(false);
  });
});

describe('has_exams in the cached events after an attendance (#144, step 4d-1)', () => {
  it('rn005 confirming an attendance reloads the events list, which now says the event has exams', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(
      () => ({ events: useEvents(), confirm: useConfirmAttendance(OPEN) }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.events.isSuccess).toBe(true);
    });
    expect(cachedEvent(queryClient, OPEN)?.has_exams).toBe(false);
    const reads = countListReads();
    await act(() => result.current.confirm.mutateAsync(ANA));
    await waitFor(() => {
      expect(cachedEvent(queryClient, OPEN)?.has_exams).toBe(true);
    });
    expect(reads.count).toBe(1);
  });

  it('rn005 rn016 after a recent write of the event, a confirmed attendance shows exams at once, even with a late read, and the name stays the written one', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(
      () => ({
        events: useEvents(),
        update: useUpdateEvent(),
        confirm: useConfirmAttendance(OPEN),
      }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.events.isSuccess).toBe(true);
    });
    const late = lateListFromNow();
    await act(() => result.current.update.mutateAsync({ id: OPEN, input: { name: 'Renomeado' } }));
    await settled(queryClient, queryKeys.events);
    expect(cachedEvent(queryClient, OPEN)).toMatchObject({ name: 'Renomeado', has_exams: false });

    const reads = countListReads();
    await act(() => result.current.confirm.mutateAsync(ANA));
    // The recorded write now has exams.
    expect(cachedEvent(queryClient, OPEN)).toMatchObject({ name: 'Renomeado', has_exams: true });
    await waitFor(() => {
      expect(reads.count).toBe(1);
    });
    await settled(queryClient, queryKeys.events);
    // The late read (old name, no exams) changed neither.
    expect(cachedEvent(queryClient, OPEN)).toMatchObject({ name: 'Renomeado', has_exams: true });
    late.late = false;
  });

  it('rn016 a read with exams is not hidden by a recent write without them (an attendance by another examiner)', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(() => ({ events: useEvents(), update: useUpdateEvent() }), {
      wrapper,
    });
    await waitFor(() => {
      expect(result.current.events.isSuccess).toBe(true);
    });
    await act(() => result.current.update.mutateAsync({ id: OPEN, input: { name: 'Renomeado' } }));
    await settled(queryClient, queryKeys.events);
    expect(cachedEvent(queryClient, OPEN)?.has_exams).toBe(false);
    await confirmAttendance(await otherExaminer(), OPEN, ANA);
    await act(() => result.current.events.refetch());
    expect(cachedEvent(queryClient, OPEN)).toMatchObject({ name: 'Renomeado', has_exams: true });
  });

  it('rn020 removing an attendance reloads the events list, and a recent write with exams no longer hides the read', async () => {
    await confirmAttendance(await otherExaminer(), OPEN, ANA);
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(
      () => ({ events: useEvents(), update: useUpdateEvent(), remove: useRemoveAttendance() }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.events.isSuccess).toBe(true);
    });
    // The answer of the rename says the event has exams (Ana's), and is recorded.
    await act(() => result.current.update.mutateAsync({ id: OPEN, input: { name: 'Renomeado' } }));
    await settled(queryClient, queryKeys.events);
    expect(cachedEvent(queryClient, OPEN)).toMatchObject({ name: 'Renomeado', has_exams: true });

    const reads = countListReads();
    await act(() => result.current.remove.mutateAsync({ eventId: OPEN, studentId: ANA }));
    await waitFor(() => {
      expect(cachedEvent(queryClient, OPEN)?.has_exams).toBe(false);
    });
    expect(reads.count).toBe(1);
    expect(cachedEvent(queryClient, OPEN)?.name).toBe('Renomeado');
  });

  it('rn020 a removal refused because the exam is gone also lets the read decide', async () => {
    const other = await otherExaminer();
    await confirmAttendance(other, OPEN, ANA);
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(
      () => ({ events: useEvents(), update: useUpdateEvent(), remove: useRemoveAttendance() }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.events.isSuccess).toBe(true);
    });
    await act(() => result.current.update.mutateAsync({ id: OPEN, input: { name: 'Renomeado' } }));
    await settled(queryClient, queryKeys.events);
    expect(cachedEvent(queryClient, OPEN)?.has_exams).toBe(true);
    // Another examiner removed it first: 404 "Exame não encontrado".
    await other.delete(`/events/${OPEN}/exams/${ANA}`);
    const refused = await failure(
      act(() => result.current.remove.mutateAsync({ eventId: OPEN, studentId: ANA })),
    );
    expect([refused.status, refused.message]).toEqual([404, 'Exame não encontrado']);
    await waitFor(() => {
      expect(cachedEvent(queryClient, OPEN)?.has_exams).toBe(false);
    });
  });

  it('rn016 the 409 of the lock shows the event with exams and reloads the list', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(() => ({ events: useEvents(), update: useUpdateEvent() }), {
      wrapper,
    });
    await waitFor(() => {
      expect(result.current.events.isSuccess).toBe(true);
    });
    await act(() => result.current.update.mutateAsync({ id: OPEN, input: { name: 'Renomeado' } }));
    await settled(queryClient, queryKeys.events);
    // Another examiner confirms an attendance: the cache still says no exams.
    await confirmAttendance(await otherExaminer(), OPEN, ANA);
    const late = lateListFromNow();
    const reads = countListReads();
    const refused = await failure(
      act(() => result.current.update.mutateAsync({ id: OPEN, input: { profile_id: SENSEI } })),
    );
    expect(isEventProfileLocked(refused)).toBe(true);
    expect(cachedEvent(queryClient, OPEN)).toMatchObject({ name: 'Renomeado', has_exams: true });
    await waitFor(() => {
      expect(reads.count).toBe(1);
    });
    await settled(queryClient, queryKeys.events);
    expect(cachedEvent(queryClient, OPEN)).toMatchObject({
      name: 'Renomeado',
      profile_id: 'main',
      has_exams: true,
    });
    late.late = false;
  });
});

describe('a refusal of the profile an event chose reloads the profiles (#144)', () => {
  it('rn016 404: the profile leaves the cached profiles; 409 (copying or being deleted): they reload', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(
      () => ({
        profiles: useRequirementProfiles(),
        create: useCreateEvent(),
        update: useUpdateEvent(),
      }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.profiles.isSuccess).toBe(true);
    });
    expect(cachedProfileIds(queryClient)).toEqual(['main', SUMMER, SENSEI]);
    const profileReads = { count: 0 };
    server.use(
      http.get(`${TEST_API_URL}/requirement-profiles`, () => {
        profileReads.count += 1;
        return undefined;
      }),
    );

    const copying = await failure(
      act(() =>
        result.current.create.mutateAsync({
          name: 'Exame',
          exam_date: '2027-03-20',
          profile_id: SUMMER,
        }),
      ),
    );
    expect(copying.message).toBe(MSG_EVENT_PROFILE_COPYING);
    await waitFor(() => {
      expect(profileReads.count).toBe(1);
    });

    // "Perfil do Sensei" deleted on the server meanwhile.
    db.requirementProfiles = db.requirementProfiles.filter((profile) => profile.id !== SENSEI);
    const gone = await failure(
      act(() => result.current.update.mutateAsync({ id: OPEN, input: { profile_id: SENSEI } })),
    );
    expect(gone.message).toBe(MSG_PROFILE_NOT_FOUND);
    expect(cachedProfileIds(queryClient)).toEqual(['main', SUMMER]);
    await waitFor(() => {
      expect(profileReads.count).toBe(2);
    });
    await settled(queryClient, queryKeys.requirementProfiles);
    expect(cachedProfileIds(queryClient)).toEqual(['main', SUMMER]);
  });

  it('rn016 other refusals leave the profiles alone', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(
      () => ({ profiles: useRequirementProfiles(), update: useUpdateEvent() }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.profiles.isSuccess).toBe(true);
    });
    const profileReads = { count: 0 };
    server.use(
      http.get(`${TEST_API_URL}/requirement-profiles`, () => {
        profileReads.count += 1;
        return undefined;
      }),
    );
    const locked = await failure(
      act(() => result.current.update.mutateAsync({ id: CLOSED, input: { profile_id: SENSEI } })),
    );
    expect(isEventProfileLocked(locked)).toBe(true);
    const invalid = await failure(
      act(() =>
        result.current.update.mutateAsync({ id: CLOSED, input: { profile_id: 'x'.repeat(65) } }),
      ),
    );
    expect(invalid.status).toBe(400);
    expect(profileReads.count).toBe(0);
    expect(cachedProfileIds(queryClient)).toEqual(['main', SUMMER, SENSEI]);
  });
});
