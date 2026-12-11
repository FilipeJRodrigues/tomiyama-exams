/**
 * What the session did or saw of the requirement profiles a moment ago (#144, step 4b): the
 * profiles it created (a 404 or a list without them is passing for a few seconds), the end of a
 * copy (a list read right after it is read once more ~2 s later), the copies it resumed (a read
 * that started before the 202 never shows the copy stalled again) and the place of a new profile
 * in the list (the order of the API). Per `QueryClient`, dropped at the end of the session.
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
  profileClock,
  recordCopyEnd,
  recordCreatedProfile,
  recordListRead,
  recordResumedCopy,
  settleResumedCopy,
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

/**
 * The clock of the records is `performance` (monotonic); `Date` is faked too, so a test can
 * move the system clock alone (`vi.setSystemTime`) and see that the records do not follow it.
 */
const PROFILE_FAKE_CLOCK = {
  toFake: ['Date', 'performance'],
  now: new Date(2026, 11, 3, 10),
} satisfies Parameters<typeof vi.useFakeTimers>[0];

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
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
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

  it('rn017 places a new profile as name_sort_key orders it: by code point, not by the language', () => {
    const list = [MAIN_PROFILE, profile('a', 'Perfil - novo'), profile('c', 'Perfil x')];
    expect(withProfile(list, profile('b', 'Perfil (antigo)')).map((item) => item.name)).toEqual([
      'Principal',
      'Perfil (antigo)',
      'Perfil - novo',
      'Perfil x',
    ]);
    // The same name without case and accents: the name as written, then the id.
    const twins = [MAIN_PROFILE, profile('a', 'Verão'), profile('c', 'verao')];
    expect(withProfile(twins, profile('b', 'Verao')).map((item) => item.name)).toEqual([
      'Principal',
      'Verao',
      'Verão',
      'verao',
    ]);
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
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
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
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    const start = profileClock();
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

  describe('a copy resumed by the session', () => {
    const stalled: RequirementProfile = {
      ...SUMMER,
      status: 'COPYING',
      copied_items: 8,
      copy_updated_at: '2026-11-20T12:06:00+00:00',
      copy_stalled: true,
    };
    const resumed: RequirementProfile = {
      ...stalled,
      copy_updated_at: '2026-12-03T13:00:00+00:00',
      copy_stalled: false,
    };

    it('rn017 a read that started before the 202 (or in the same millisecond) does not show it stalled again', () => {
      vi.useFakeTimers(PROFILE_FAKE_CLOCK);
      const session = new QueryClient();
      const before = profileClock();
      vi.advanceTimersByTime(1);
      recordResumedCopy(session, resumed);
      const progressed = { ...resumed, copied_items: 16 };
      // As the cache has it (the 202, or a reread after it with the progress).
      expect(settleResumedCopy(session, stalled, [MAIN_PROFILE, progressed], before)).toBe(
        progressed,
      );
      expect(settleResumedCopy(session, stalled, [MAIN_PROFILE, resumed], profileClock())).toBe(
        resumed,
      );
      // The cache no longer has it (or has no list): as the 202 brought it.
      expect(settleResumedCopy(session, stalled, [MAIN_PROFILE], before)).toEqual(resumed);
      expect(settleResumedCopy(session, stalled, undefined, before)).toEqual(resumed);
    });

    it('rn017 a read that started after the 202 goes in as read, stalled too (15 min later)', () => {
      vi.useFakeTimers(PROFILE_FAKE_CLOCK);
      const session = new QueryClient();
      recordResumedCopy(session, resumed);
      vi.advanceTimersByTime(1);
      expect(settleResumedCopy(session, stalled, [MAIN_PROFILE, resumed], profileClock())).toBe(
        stalled,
      );
    });

    it('rn017 a read that does not show the copy stalled goes in as read', () => {
      const session = new QueryClient();
      const before = profileClock();
      recordResumedCopy(session, resumed);
      const cached = [MAIN_PROFILE, resumed];
      const older = { ...stalled, copy_stalled: false };
      const ready: RequirementProfile = { ...resumed, status: 'READY' };
      const deleting: RequirementProfile = { ...stalled, status: 'DELETING' };
      expect(settleResumedCopy(session, older, cached, before)).toBe(older);
      expect(settleResumedCopy(session, ready, cached, before)).toBe(ready);
      expect(settleResumedCopy(session, deleting, cached, before)).toBe(deleting);
    });

    it('only for the profile resumed, and only in that session', () => {
      const session = new QueryClient();
      const other = new QueryClient();
      const before = profileClock();
      recordResumedCopy(session, resumed);
      const otherStalled = { ...stalled, id: 'outro' };
      expect(settleResumedCopy(session, otherStalled, [MAIN_PROFILE, resumed], before)).toBe(
        otherStalled,
      );
      expect(settleResumedCopy(other, stalled, [MAIN_PROFILE, resumed], before)).toBe(stalled);
    });
  });

  describe('the clock of the records: monotonic, not the system clock', () => {
    const stalled: RequirementProfile = { ...SUMMER, status: 'COPYING', copy_stalled: true };
    const resumed: RequirementProfile = { ...stalled, copy_stalled: false };
    const HOUR_MS = 3_600_000;

    it('profileClock is performance.now(): a change of the system clock does not move it', () => {
      vi.useFakeTimers(PROFILE_FAKE_CLOCK);
      const at = profileClock();
      expect(at).toBe(performance.now());
      vi.setSystemTime(Date.now() + HOUR_MS);
      expect(profileClock()).toBe(at);
      vi.setSystemTime(Date.now() - 2 * HOUR_MS);
      expect(profileClock()).toBe(at);
      vi.advanceTimersByTime(5);
      expect(profileClock()).toBe(at + 5);
    });

    it('a profile created a moment ago stays recent when the system clock jumps ahead, and goes after 10 s when it goes back', () => {
      vi.useFakeTimers(PROFILE_FAKE_CLOCK);
      const session = new QueryClient();
      recordCreatedProfile(session, 'novo');
      vi.setSystemTime(Date.now() + HOUR_MS);
      expect(isRecentlyCreated(session, 'novo')).toBe(true);
      vi.setSystemTime(Date.now() - 2 * HOUR_MS);
      vi.advanceTimersByTime(CREATED_PROFILE_GRACE_MS);
      expect(isRecentlyCreated(session, 'novo')).toBe(false);
    });

    it('a list read right after the end of the copy is read once more though the system clock jumped ahead', () => {
      vi.useFakeTimers(PROFILE_FAKE_CLOCK);
      const session = new QueryClient();
      recordCopyEnd(session, SUMMER.id);
      vi.setSystemTime(Date.now() + HOUR_MS);
      recordListRead(session, 'lista', profileClock());
      expect(needsSecondRead(session, SUMMER.id, 'lista')).toBe(true);
      vi.advanceTimersByTime(COPY_END_SECOND_READ_MS);
      recordListRead(session, 'lista', profileClock());
      expect(needsSecondRead(session, SUMMER.id, 'lista')).toBe(false);
    });

    it('rn017 the system clock set back after a resume: a read started after the 202 still shows a real stop, one started before still does not', () => {
      vi.useFakeTimers(PROFILE_FAKE_CLOCK);
      const session = new QueryClient();
      const before = profileClock();
      vi.advanceTimersByTime(1);
      recordResumedCopy(session, resumed);
      vi.setSystemTime(Date.now() - HOUR_MS);
      vi.advanceTimersByTime(1);
      const after = profileClock();
      expect(settleResumedCopy(session, stalled, [MAIN_PROFILE, resumed], after)).toBe(stalled);
      vi.setSystemTime(Date.now() + 2 * HOUR_MS);
      expect(settleResumedCopy(session, stalled, [MAIN_PROFILE, resumed], before)).toBe(resumed);
    });
  });

  it('the end of the session forgets it all', () => {
    const session = new QueryClient();
    recordCreatedProfile(session, 'novo');
    recordCopyEnd(session, SUMMER.id);
    recordListRead(session, 'lista', profileClock());
    recordResumedCopy(session, { ...SUMMER, copy_stalled: false });
    forgetRecentProfiles(session);
    expect(isRecentlyCreated(session, 'novo')).toBe(false);
    expect(needsSecondRead(session, SUMMER.id, 'lista')).toBe(false);
    const stalled: RequirementProfile = { ...SUMMER, status: 'COPYING', copy_stalled: true };
    expect(settleResumedCopy(session, stalled, undefined, 0)).toBe(stalled);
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
