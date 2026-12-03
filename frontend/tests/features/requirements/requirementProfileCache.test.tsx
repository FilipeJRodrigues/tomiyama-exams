/**
 * The cache of the requirement profiles and of the lists by profile (#144, RN017): each
 * profile has its own lists (the main one keeps the key it had before the profiles), a write in
 * one profile never enters another's list, the reread of a profile replaces it in the list of
 * profiles, the end of a copy reloads its lists, and a 404 takes the profile out.
 */
import { QueryClient, hashKey } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  queryKeys,
  useCreateRequirement,
  useRequirementProfileReread,
  useRequirementProfiles,
  useRequirements,
} from '../../../src/api/queries';
import type { RequirementProfile } from '../../../src/api/types';
import { AppProviders } from '../../../src/app/AppProviders';
import { createMockAuth } from '../../../src/auth/mockAuth';
import { MOCK_MASTER_EMAIL } from '../../../src/auth/mockConstants';
import {
  MOCK_PROFILE_IDS,
  createMockDb,
  mockBelts,
  mockRequirements,
  type MockDb,
} from '../../../src/mocks/data';
import { createHandlers } from '../../../src/mocks/handlers';
import { server, TEST_API_URL } from '../../msw-server';

const MARROM = mockBelts.find((belt) => belt.name === 'Marrom')!.id;
const NEW_ITEM = {
  belt_id: MARROM,
  kind: 'THEORY' as const,
  category: 'Vocabulário',
  description: 'Começar',
  expected_answer: 'Hajime',
};

let db: MockDb;

function newQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
}

async function wrapperFor(queryClient: QueryClient) {
  const auth = createMockAuth(null);
  await auth.signIn({ email: MOCK_MASTER_EMAIL, password: 'senha-teste', role: 'examiner' });
  return ({ children }: { children: ReactNode }) => (
    <AppProviders auth={auth} apiUrl={TEST_API_URL} queryClient={queryClient}>
      {children}
    </AppProviders>
  );
}

function cachedProfiles(queryClient: QueryClient): RequirementProfile[] | undefined {
  return queryClient.getQueryData<RequirementProfile[]>(queryKeys.requirementProfiles);
}

describe('cache of the requirement profiles (#144)', () => {
  beforeEach(() => {
    db = createMockDb({ requirementProfiles: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  it('rn017 the main profile keeps the key of its lists; another profile has its own', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(
      () => ({
        named: useRequirements({ profile_id: 'main', belt_id: MARROM }),
        unnamed: useRequirements({ belt_id: MARROM }),
        ready: useRequirements({ profile_id: MOCK_PROFILE_IDS.ready, belt_id: MARROM }),
      }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.ready.data).toHaveLength(7);
    });
    expect(result.current.named.data).toBe(result.current.unnamed.data);
    expect(queryClient.getQueryData(queryKeys.requirements({ belt_id: MARROM }))).toHaveLength(7);
    expect(
      queryClient.getQueryData(
        queryKeys.requirements({ profile_id: MOCK_PROFILE_IDS.ready, belt_id: MARROM }),
      ),
    ).toHaveLength(7);
    expect(result.current.ready.data?.[0]?.id).not.toBe(result.current.named.data?.[0]?.id);
  });

  it('rn017 an item created in one profile shows in its list, never in the main one', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(
      () => ({
        main: useRequirements({ belt_id: MARROM }),
        ready: useRequirements({ profile_id: MOCK_PROFILE_IDS.ready, belt_id: MARROM }),
        create: useCreateRequirement(),
      }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.ready.data).toHaveLength(7);
    });
    await act(async () => {
      await result.current.create.mutateAsync({ ...NEW_ITEM, profile_id: MOCK_PROFILE_IDS.ready });
    });
    await waitFor(() => {
      expect(result.current.ready.data?.map((item) => item.description)).toContain('Começar');
    });
    expect(result.current.main.data?.map((item) => item.description)).not.toContain('Começar');
    expect(result.current.main.data).toHaveLength(7);
  });

  it('the reread replaces the profile in the list; the end of the copy reloads its lists', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result, rerender } = renderHook(
      ({ reread }: { reread: boolean }) => ({
        profiles: useRequirementProfiles(),
        marrom: useRequirements({ profile_id: MOCK_PROFILE_IDS.copying, belt_id: MARROM }),
        reread: useRequirementProfileReread(MOCK_PROFILE_IDS.copying, reread),
      }),
      { wrapper, initialProps: { reread: false } },
    );
    await waitFor(() => {
      expect(result.current.marrom.data).toEqual([]);
    });
    expect(result.current.profiles.data?.[1]).toMatchObject({
      status: 'COPYING',
      copied_items: 8,
    });

    // Enabled: it starts from the profile as the list showed it (its first reread comes one
    // interval after the list). A reread takes the profile's place in the list (each read of the
    // simulated API copies 8 more items).
    rerender({ reread: true });
    expect(result.current.reread.data).toMatchObject({ copied_items: 8 });
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: queryKeys.requirementProfile(MOCK_PROFILE_IDS.copying),
      });
    });
    expect(cachedProfiles(queryClient)?.[1]?.copied_items).toBeGreaterThanOrEqual(16);
    // Until the copy ends (READY): then the lists of the profile reload, now whole.
    while (cachedProfiles(queryClient)?.[1]?.status === 'COPYING') {
      await act(async () => {
        await queryClient.refetchQueries({
          queryKey: queryKeys.requirementProfile(MOCK_PROFILE_IDS.copying),
        });
      });
    }
    expect(cachedProfiles(queryClient)?.[1]).toMatchObject({
      status: 'READY',
      copied_items: mockRequirements.length,
    });
    await waitFor(() => {
      expect(result.current.marrom.data).toHaveLength(7);
    });
  });

  it('a 404 of a profile list or reread takes the profile out of the list of profiles', async () => {
    const queryClient = newQueryClient();
    const wrapper = await wrapperFor(queryClient);
    const { result } = renderHook(() => useRequirementProfiles(), { wrapper });
    await waitFor(() => {
      expect(result.current.data).toHaveLength(3);
    });
    // The API still lists it (a late list), but its items answer 404: it leaves the cache.
    server.use(
      http.get(`${TEST_API_URL}/requirements`, () =>
        HttpResponse.json({ message: 'Perfil de requisitos não encontrado' }, { status: 404 }),
      ),
    );
    const removed: string[] = [];
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated') return;
      if (event.query.queryHash !== hashKey(queryKeys.requirementProfiles)) return;
      const list = event.query.state.data as RequirementProfile[] | undefined;
      if (list && !list.some((profile) => profile.id === MOCK_PROFILE_IDS.ready)) {
        removed.push('ready');
      }
    });
    const { result: items } = renderHook(
      () => useRequirements({ profile_id: MOCK_PROFILE_IDS.ready, belt_id: MARROM }),
      { wrapper },
    );
    await waitFor(() => {
      expect(items.current.isError).toBe(true);
    });
    expect(removed.length).toBeGreaterThan(0);
  });
});
