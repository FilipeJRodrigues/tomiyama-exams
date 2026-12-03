/**
 * The requirement profiles the session has seen ready (#144, RN017): a profile `READY` never goes
 * back to `COPYING` (`backend/README.md`), so a late read (the list or the reread of the profile)
 * that still has it copying never takes it back. Every other change goes in as read: the progress,
 * the deletion and its undoing, the other fields and new profiles.
 */
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import {
  forgetReadyProfiles,
  settleProfileRead,
  settleProfileReads,
} from '../../../src/api/readyProfiles';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';

const COPYING: RequirementProfile = {
  ...MAIN_PROFILE,
  id: '6f2a1b3c-4d5e-4f6a-9b7c-8d9e0f1a2b02',
  name: 'Perfil de verão',
  is_main: false,
  status: 'COPYING',
  source_profile_id: 'main',
  created_at: '2026-12-01T12:00:00Z',
  copy_updated_at: '2026-12-01T12:00:05Z',
  copied_items: 8,
  total_items: 22,
};
const COPYING_16: RequirementProfile = { ...COPYING, copied_items: 16 };
const READY: RequirementProfile = { ...COPYING, status: 'READY', copied_items: 22 };
const DELETING: RequirementProfile = {
  ...READY,
  status: 'DELETING',
  delete_updated_at: '2026-12-01T12:10:00Z',
};
const OTHER: RequirementProfile = {
  ...COPYING,
  id: '7a3b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c03',
  name: 'Perfil de inverno',
};

describe('settleProfileRead (#144)', () => {
  it('rn017 a late read still copying never takes back a profile seen ready: the cached one stays', () => {
    const queryClient = new QueryClient();
    expect(settleProfileRead(queryClient, COPYING, undefined)).toBe(COPYING);
    expect(settleProfileRead(queryClient, READY, [MAIN_PROFILE, COPYING])).toBe(READY);
    const cached = [MAIN_PROFILE, { ...READY }];
    expect(settleProfileRead(queryClient, COPYING_16, cached)).toBe(cached[1]);
  });

  it('rn017 out of the cache, the profile stays as it last went there', () => {
    const queryClient = new QueryClient();
    settleProfileRead(queryClient, READY, undefined);
    expect(settleProfileRead(queryClient, COPYING_16, undefined)).toBe(READY);
    expect(settleProfileRead(queryClient, COPYING_16, [MAIN_PROFILE])).toBe(READY);
    // A cache that has it copying (put there by hand) is no proof either.
    expect(settleProfileRead(queryClient, COPYING_16, [COPYING])).toBe(READY);
  });

  it('rn017 a profile seen ready goes to DELETING and back to READY; a late copying read keeps the deletion', () => {
    const queryClient = new QueryClient();
    settleProfileRead(queryClient, READY, undefined);
    expect(settleProfileRead(queryClient, DELETING, [READY])).toBe(DELETING);
    expect(settleProfileRead(queryClient, COPYING_16, [DELETING])).toBe(DELETING);
    expect(settleProfileRead(queryClient, COPYING_16, undefined)).toBe(DELETING);
    // The deletion undone (an event uses it): back to the status it had before.
    expect(settleProfileRead(queryClient, READY, [DELETING])).toBe(READY);
  });

  it('rn017 a profile never seen ready moves as read: progress, deletion and back to COPYING', () => {
    const queryClient = new QueryClient();
    const stalledDeletion = { ...COPYING, status: 'DELETING' as const };
    expect(settleProfileRead(queryClient, COPYING, undefined)).toBe(COPYING);
    expect(settleProfileRead(queryClient, COPYING_16, [COPYING])).toBe(COPYING_16);
    expect(settleProfileRead(queryClient, stalledDeletion, [COPYING_16])).toBe(stalledDeletion);
    // The deletion of a stalled copy undone: COPYING again, as it was.
    expect(settleProfileRead(queryClient, COPYING_16, [stalledDeletion])).toBe(COPYING_16);
  });

  it('a list keeps the other fields and the new profiles as read, in its order', () => {
    const queryClient = new QueryClient();
    const first = settleProfileReads(queryClient, [MAIN_PROFILE, READY], undefined);
    expect(first).toEqual([MAIN_PROFILE, READY]);
    const renamed = { ...READY, name: 'Perfil de verão 2027' };
    const late = settleProfileReads(queryClient, [MAIN_PROFILE, OTHER, COPYING_16], first);
    expect(late).toEqual([MAIN_PROFILE, OTHER, READY]);
    expect(settleProfileReads(queryClient, [MAIN_PROFILE, renamed, OTHER], late)).toEqual([
      MAIN_PROFILE,
      renamed,
      OTHER,
    ]);
  });

  it('each session has its own record, dropped at its end', () => {
    const first = new QueryClient();
    const second = new QueryClient();
    settleProfileRead(first, READY, undefined);
    expect(settleProfileRead(second, COPYING_16, undefined)).toBe(COPYING_16);
    expect(settleProfileRead(first, COPYING_16, undefined)).toBe(READY);
    forgetReadyProfiles(first);
    expect(settleProfileRead(first, COPYING_16, undefined)).toBe(COPYING_16);
  });
});
