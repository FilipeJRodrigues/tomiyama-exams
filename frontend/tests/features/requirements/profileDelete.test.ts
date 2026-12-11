/**
 * "Excluir perfil" (§ 6.5, § 3.2.1, RN017, #144, step 4c-2), without the screen: when "Excluir" is
 * offered, when the profile is read again, the texts of the dialog and of the notices, how the
 * refusals of the API are told apart, and what the session keeps of a deletion it asked for so
 * that a late read of the profiles never takes the profile out of `DELETING` nor back to
 * "Exclusão parada" (by the monotonic clock of the records).
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, networkError } from '../../../src/api/client';
import {
  MSG_DELETE_COPY_IN_PROGRESS,
  MSG_PROFILE_IN_USE,
  MSG_PROFILE_IS_COPY_SOURCE,
} from '../../../src/api/queries';
import {
  CREATED_PROFILE_GRACE_MS,
  deletionOf,
  forgetRecentProfiles,
  isRecentlyCreated,
  profileClock,
  recordCreatedProfile,
  recordDeletion,
  settleDeletedProfile,
} from '../../../src/api/recentProfiles';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import { isFinalDeleteRefusal } from '../../../src/features/requirements/profileFormModel';
import {
  DELETE_PROFILE_FAILURE_TITLE,
  DELETE_PROFILE_TITLE,
  PROFILE_LIMIT_REASON,
  RESUME_COPY_FAILURE_TITLE,
  RESUME_DELETION_FAILURE_TITLE,
  canDelete,
  deleteProfileQuestion,
  deletionResumedNotice,
  deletionStartedNotice,
  isProfileMoving,
  profileDeletedNotice,
} from '../../../src/features/requirements/profileText';
import { initialMockProfiles } from '../../../src/mocks/data';

const [SENSEI] = initialMockProfiles as [RequirementProfile, RequirementProfile];

function profile(fields: Partial<RequirementProfile>): RequirementProfile {
  return { ...SENSEI, ...fields };
}

const ready = profile({});
const copying = profile({ status: 'COPYING', copied_items: 8 });
const copyStalled = profile({ status: 'COPYING', copy_stalled: true });
const deleting = profile({ status: 'DELETING', delete_updated_at: '2026-12-11T12:00:00+00:00' });
const deleteStalled = profile({
  status: 'DELETING',
  delete_updated_at: null,
  delete_stalled: true,
});

/** The clock of the records is `performance` (monotonic); `Date` is faked to move it alone. */
const PROFILE_FAKE_CLOCK = {
  toFake: ['Date', 'performance'],
  now: new Date(2026, 11, 11, 10),
} satisfies Parameters<typeof vi.useFakeTimers>[0];

afterEach(() => {
  vi.useRealTimers();
});

describe('"Excluir perfil": when it is offered and the texts (§ 6.5)', () => {
  it('rn017 "Excluir" is offered for a profile that is not the main one, ready or with its copy stalled', () => {
    expect(canDelete(ready)).toBe(true);
    expect(canDelete(copyStalled)).toBe(true);
    // Never the main one (the master included: the API answers 403 to everyone).
    expect(canDelete(MAIN_PROFILE)).toBe(false);
    // Not while its copy goes on (409), nor once it is being deleted, going on or stalled.
    expect(canDelete(copying)).toBe(false);
    expect(canDelete(deleting)).toBe(false);
    expect(canDelete(deleteStalled)).toBe(false);
  });

  it('rn017 the profile is read again while its copy or its deletion goes on, not when stalled', () => {
    expect(isProfileMoving(copying)).toBe(true);
    expect(isProfileMoving(deleting)).toBe(true);
    expect(isProfileMoving(copyStalled)).toBe(false);
    expect(isProfileMoving(deleteStalled)).toBe(false);
    expect(isProfileMoving(ready)).toBe(false);
    expect(isProfileMoving(MAIN_PROFILE)).toBe(false);
  });

  it('rn017 a 202 already stalled (the API could not start the deletion): the notice says it was asked for, not started', () => {
    expect(deletionStartedNotice(deleteStalled)).toBe(
      'Exclusão do perfil “Perfil do Sensei” pedida.',
    );
    expect(deletionStartedNotice(deleteStalled)).not.toMatch(/iniciada/);
    // Going on (not stalled): started.
    expect(deletionStartedNotice(deleting)).toMatch(/iniciada\.$/);
  });

  it('rn017 "Retomar exclusão" with a 202 still stalled (its start failed again): the notice says it was asked for, as the first DELETE, not resumed', () => {
    expect(deletionResumedNotice(deleteStalled)).toBe(
      'Exclusão do perfil “Perfil do Sensei” pedida.',
    );
    expect(deletionResumedNotice(deleteStalled)).not.toMatch(/retomada/);
    // Going on again: resumed.
    expect(deletionResumedNotice(deleting)).toBe('Exclusão do perfil “Perfil do Sensei” retomada.');
  });

  it('the dialog, the notices and the refusals in pt-BR, sentence case, with the name of the profile', () => {
    expect(DELETE_PROFILE_TITLE).toBe('Excluir perfil');
    expect(deleteProfileQuestion(ready)).toBe(
      'Excluir o perfil “Perfil do Sensei”? Os requisitos dele serão apagados, e isso não pode ser desfeito.',
    );
    expect(deletionStartedNotice(deleting)).toBe('Exclusão do perfil “Perfil do Sensei” iniciada.');
    expect(deletionStartedNotice(deleteStalled)).toBe(
      'Exclusão do perfil “Perfil do Sensei” pedida.',
    );
    expect(deletionResumedNotice(deleting)).toBe('Exclusão do perfil “Perfil do Sensei” retomada.');
    expect(profileDeletedNotice(deleting)).toBe('Perfil “Perfil do Sensei” excluído.');
    expect(DELETE_PROFILE_FAILURE_TITLE).toBe('Não foi possível excluir o perfil');
    expect(RESUME_DELETION_FAILURE_TITLE).toBe('Não foi possível retomar a exclusão');
    expect(RESUME_COPY_FAILURE_TITLE).toBe('Não foi possível retomar a cópia');
    // Sentence case: no word in capitals beyond the first letter (§ 6).
    for (const text of [
      DELETE_PROFILE_TITLE,
      deleteProfileQuestion(ready),
      deletionStartedNotice(deleting),
      deletionStartedNotice(deleteStalled),
      deletionResumedNotice(deleting),
      profileDeletedNotice(deleting),
      DELETE_PROFILE_FAILURE_TITLE,
      RESUME_DELETION_FAILURE_TITLE,
      PROFILE_LIMIT_REASON,
    ]) {
      expect(text).not.toMatch(/\b[A-ZÀ-Ý]{2,}\b/);
    }
  });

  it('rn017 tells the refusals no new try would change (only "Fechar") from the ones that may go again', () => {
    expect(MSG_PROFILE_IN_USE).toBe('O perfil é usado por um evento e não pode ser excluído');
    for (const error of [
      new ApiError(409, MSG_PROFILE_IN_USE),
      new ApiError(409, MSG_DELETE_COPY_IN_PROGRESS),
      new ApiError(409, MSG_PROFILE_IS_COPY_SOURCE),
      new ApiError(404, 'Perfil de requisitos não encontrado'),
      new ApiError(403, 'O perfil principal não pode ser excluído'),
    ]) {
      expect(isFinalDeleteRefusal(error)).toBe(true);
    }
    for (const error of [
      new ApiError(
        409,
        'Os perfis de requisitos estão sendo alterados por outra pessoa. Tente de novo.',
      ),
      new ApiError(503, 'Sistema ocupado no momento. Tente de novo em instantes.'),
      new ApiError(500, 'Erro no servidor. Tente de novo.'),
      networkError(),
      new Error(MSG_PROFILE_IN_USE),
      null,
      undefined,
    ]) {
      expect(isFinalDeleteRefusal(error)).toBe(false);
    }
  });
});

describe('a deletion the session asked for (#144, step 4c-2)', () => {
  it('rn017 a read that started before the 202 (or in the same millisecond) does not take the profile out of DELETING', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    const before = profileClock();
    vi.advanceTimersByTime(100);
    recordDeletion(session, deleting);
    const at = profileClock();
    // Read on the server before the deletion: ready, or with its copy stalled.
    expect(settleDeletedProfile(session, ready, [MAIN_PROFILE, deleting], before)).toEqual(
      deleting,
    );
    expect(settleDeletedProfile(session, copyStalled, [MAIN_PROFILE, deleting], at)).toEqual(
      deleting,
    );
    // The cache no longer has it so: as the 202 brought it.
    expect(settleDeletedProfile(session, ready, [MAIN_PROFILE, ready], before)).toEqual(deleting);
    expect(settleDeletedProfile(session, ready, undefined, before)).toEqual(deleting);
  });

  it('rn017 a read that started before the 202 of "Retomar exclusão" does not show it stalled again', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    recordDeletion(session, deleteStalled);
    vi.advanceTimersByTime(5000);
    const before = profileClock();
    vi.advanceTimersByTime(100);
    recordDeletion(session, deleting);
    expect(settleDeletedProfile(session, deleteStalled, [MAIN_PROFILE, deleting], before)).toEqual(
      deleting,
    );
  });

  it('rn017 a read that started after the 202 goes in as read, stalled too (15 min later)', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    recordDeletion(session, deleting);
    vi.advanceTimersByTime(1);
    const after = profileClock();
    expect(settleDeletedProfile(session, deleteStalled, [MAIN_PROFILE, deleting], after)).toEqual(
      deleteStalled,
    );
  });

  it('rn017 the system clock set back after the 202: a read started after it still goes in as read', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    recordDeletion(session, deleting);
    vi.setSystemTime(new Date(2026, 11, 11, 9));
    vi.advanceTimersByTime(10);
    expect(
      settleDeletedProfile(session, deleteStalled, [MAIN_PROFILE, deleting], profileClock()),
    ).toEqual(deleteStalled);
  });

  it('only for the profile deleted, and only in that session; the end of the session forgets it', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    const other = new QueryClient();
    const before = profileClock();
    vi.advanceTimersByTime(1);
    recordDeletion(session, deleting);
    const otherProfile = profile({ id: 'outro', name: 'Outro' });
    expect(settleDeletedProfile(session, otherProfile, [otherProfile], before)).toBe(otherProfile);
    expect(settleDeletedProfile(other, ready, [ready], before)).toBe(ready);
    expect(deletionOf(session, SENSEI.id)).toEqual(deleting);
    expect(deletionOf(session, 'outro')).toBeUndefined();
    expect(deletionOf(other, SENSEI.id)).toBeUndefined();

    forgetRecentProfiles(session);
    expect(deletionOf(session, SENSEI.id)).toBeUndefined();
    expect(settleDeletedProfile(session, ready, [deleting], before)).toBe(ready);
  });

  it('a profile created a moment ago and then deleted is no longer taken as passing on a 404', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    recordCreatedProfile(session, SENSEI.id);
    expect(isRecentlyCreated(session, SENSEI.id)).toBe(true);
    vi.advanceTimersByTime(1000);
    recordDeletion(session, deleting);
    expect(isRecentlyCreated(session, SENSEI.id)).toBe(false);
    expect(CREATED_PROFILE_GRACE_MS).toBeGreaterThan(1000);
  });
});
