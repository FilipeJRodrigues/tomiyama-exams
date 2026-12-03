/**
 * What the session did or saw of the requirement profiles a moment ago (#144, step 4b): the
 * profiles it created (a 404 or a list without them is passing for a few seconds), the end of a
 * copy (a list read right after it is read once more ~2 s later) and the place of a new profile in
 * the list (the order of the API). Per `QueryClient`, dropped at the end of the session.
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COPY_END_SECOND_READ_MS,
  CREATED_PROFILE_GRACE_MS,
  CREATED_PROFILE_RETRIES,
  CREATED_PROFILE_RETRY_MS,
  forgetRecentProfiles,
  isRecentlyCreated,
  keepRecentlyCreated,
  needsSecondRead,
  recordCopyEnd,
  recordCreatedProfile,
  recordListRead,
  withProfile,
} from '../../../src/api/recentProfiles';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import { initialMockProfiles } from '../../../src/mocks/data';

const [SENSEI, SUMMER] = initialMockProfiles as [RequirementProfile, RequirementProfile];

type RecentProfiles = typeof import('../../../src/api/recentProfiles');

// The rest of the suite uses the stand-in of `tests/retryWaits.ts` (see `tests/setup.ts`).
const { waitBeforeProfileRead } = await vi.importActual<RecentProfiles>(
  '../../../src/api/recentProfiles',
);

function profile(id: string, name: string): RequirementProfile {
  return { ...SUMMER, id, name };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('recent requirement profiles (#144)', () => {
  it('waits are about 1 s, 5 of them, within 10 s of the creation; the second read ~2 s after the end', () => {
    expect([
      CREATED_PROFILE_RETRY_MS,
      CREATED_PROFILE_RETRIES,
      CREATED_PROFILE_GRACE_MS,
      COPY_END_SECOND_READ_MS,
    ]).toEqual([1000, 5, 10_000, 2000]);
  });

  it('a profile created by the session is recent for 10 s, only in that session', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 3, 10) });
    const session = new QueryClient();
    const other = new QueryClient();
    recordCreatedProfile(session, 'novo');
    expect(isRecentlyCreated(session, 'novo')).toBe(true);
    expect(isRecentlyCreated(session, 'outro')).toBe(false);
    expect(isRecentlyCreated(other, 'novo')).toBe(false);
    vi.advanceTimersByTime(CREATED_PROFILE_GRACE_MS - 1);
    expect(isRecentlyCreated(session, 'novo')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isRecentlyCreated(session, 'novo')).toBe(false);
  });

  it('places a new profile where the API lists it; one already there keeps its place', () => {
    const list = [MAIN_PROFILE, SUMMER, SENSEI];
    expect(withProfile(list, profile('a', 'Álvaro')).map((item) => item.name)).toEqual([
      'Principal',
      'Álvaro',
      'Perfil de verão',
      'Perfil do Sensei',
    ]);
    expect(withProfile(list, profile('z', 'perfil dos faixas pretas')).map((i) => i.name)).toEqual([
      'Principal',
      'Perfil de verão',
      'Perfil do Sensei',
      'perfil dos faixas pretas',
    ]);
    const renamed = { ...SENSEI, name: 'Aaa' };
    expect(withProfile(list, renamed)).toEqual([MAIN_PROFILE, SUMMER, renamed]);
  });

  it('a list without a profile created a moment ago keeps it, as the cache has it; not after 10 s', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 3, 10) });
    const session = new QueryClient();
    const created = profile('novo', 'Novo');
    recordCreatedProfile(session, created.id);
    const cached = [MAIN_PROFILE, created, SENSEI];
    expect(keepRecentlyCreated(session, [MAIN_PROFILE, SENSEI], cached)).toEqual(cached);
    // A profile the cache no longer has (a 404 took it out) is not brought back.
    expect(keepRecentlyCreated(session, [MAIN_PROFILE, SENSEI], [MAIN_PROFILE, SENSEI])).toEqual([
      MAIN_PROFILE,
      SENSEI,
    ]);
    vi.advanceTimersByTime(CREATED_PROFILE_GRACE_MS);
    expect(keepRecentlyCreated(session, [MAIN_PROFILE, SENSEI], cached)).toEqual([
      MAIN_PROFILE,
      SENSEI,
    ]);
  });

  it('a list read that started less than 2 s after the end of the copy is read once more', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 3, 10) });
    const session = new QueryClient();
    const start = Date.now();
    recordListRead(session, 'lista', start);
    // No end seen yet: nothing to read again.
    expect(needsSecondRead(session, SUMMER.id, 'lista')).toBe(false);
    vi.advanceTimersByTime(100);
    recordCopyEnd(session, SUMMER.id);
    expect(needsSecondRead(session, SUMMER.id, 'lista')).toBe(true);
    recordListRead(session, 'lista', start + 100 + COPY_END_SECOND_READ_MS - 1);
    expect(needsSecondRead(session, SUMMER.id, 'lista')).toBe(true);
    recordListRead(session, 'lista', start + 100 + COPY_END_SECOND_READ_MS);
    expect(needsSecondRead(session, SUMMER.id, 'lista')).toBe(false);
    // Another profile's end says nothing about this list.
    expect(needsSecondRead(session, SENSEI.id, 'lista')).toBe(false);
  });

  it('the end of the session forgets it all', () => {
    const session = new QueryClient();
    recordCreatedProfile(session, 'novo');
    recordCopyEnd(session, SUMMER.id);
    recordListRead(session, 'lista', Date.now());
    forgetRecentProfiles(session);
    expect(isRecentlyCreated(session, 'novo')).toBe(false);
    expect(needsSecondRead(session, SUMMER.id, 'lista')).toBe(false);
  });

  describe('the real wait before a profile just created is read again', () => {
    it('ends with true after the given time', async () => {
      vi.useFakeTimers();
      const ended = vi.fn();
      void waitBeforeProfileRead(CREATED_PROFILE_RETRY_MS, new AbortController().signal).then(
        ended,
      );
      await vi.advanceTimersByTimeAsync(CREATED_PROFILE_RETRY_MS - 1);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(ended).toHaveBeenCalledWith(true);
    });

    it('ends at once with false when the read is cancelled (the screen left), and the timer goes away', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const wait = waitBeforeProfileRead(CREATED_PROFILE_RETRY_MS, controller.signal);
      controller.abort();
      await expect(wait).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not wait for a read already cancelled', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      controller.abort();
      await expect(
        waitBeforeProfileRead(CREATED_PROFILE_RETRY_MS, controller.signal),
      ).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
