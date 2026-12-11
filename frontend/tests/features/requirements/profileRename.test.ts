/**
 * "Renomear perfil" (§ 6.5, § 3.2.1, RN017, #144, step 4c-1), without the screen: when the button
 * is offered, the client checks of the name (a convenience; the API decides), what "Salvar" does,
 * how the refusals of the API are told apart, and what the session keeps of a rename so that a
 * late read of the profiles never takes the old name back (by the monotonic clock of the records).
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, networkError } from '../../../src/api/client';
import {
  placeRenamed,
  profileClock,
  recordRenamedProfile,
  recordResumedCopy,
  settleRenamedProfile,
  settleResumedCopy,
  withProfileUpdate,
} from '../../../src/api/recentProfiles';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import {
  isFinalRenameRefusal,
  isNameRefusal,
  isNameTaken,
  planRename,
  validateProfileName,
} from '../../../src/features/requirements/profileFormModel';
import {
  PROFILE_NAME_HINT,
  RENAME_PROFILE_TITLE,
  canRename,
  profileRenamedNotice,
} from '../../../src/features/requirements/profileText';
import { initialMockProfiles } from '../../../src/mocks/data';

const [SENSEI, SUMMER] = initialMockProfiles as [RequirementProfile, RequirementProfile];
const NAME_TAKEN = 'Já existe um perfil de requisitos com este nome';
const PROFILES = [MAIN_PROFILE, SUMMER, SENSEI];

/** The clock of the records is `performance` (monotonic); `Date` is faked to move it alone. */
const PROFILE_FAKE_CLOCK = {
  toFake: ['Date', 'performance'],
  now: new Date(2026, 11, 11, 10),
} satisfies Parameters<typeof vi.useFakeTimers>[0];

afterEach(() => {
  vi.useRealTimers();
});

describe('"Renomear" is offered (§ 6.5)', () => {
  it('rn017 for every profile but the main one, also while it copies; never while it is being deleted', () => {
    expect(canRename(MAIN_PROFILE)).toBe(false);
    expect(canRename(SENSEI)).toBe(true);
    expect(canRename(SUMMER)).toBe(true);
    expect(canRename({ ...SUMMER, copy_stalled: true })).toBe(true);
    expect(canRename({ ...SENSEI, status: 'DELETING' })).toBe(false);
    expect(canRename({ ...SENSEI, status: 'DELETING', delete_stalled: true })).toBe(false);
  });

  it('texts: the title, the hint of the name and the notice with the new name', () => {
    expect(RENAME_PROFILE_TITLE).toBe('Renomear perfil');
    expect(PROFILE_NAME_HINT).toBe('Até 60 caracteres, sem repetir o nome de outro perfil.');
    expect(profileRenamedNotice({ ...SENSEI, name: 'Perfil da tarde' })).toBe(
      'Perfil renomeado para “Perfil da tarde”.',
    );
  });
});

describe('the name of a profile', () => {
  it('is required and has up to 60 characters, counted as the API counts them', () => {
    expect(validateProfileName('')).toBe('Informe o nome.');
    expect(validateProfileName('   ')).toBe('Informe o nome.');
    expect(validateProfileName('a'.repeat(61))).toBe('Use no máximo 60 caracteres.');
    expect(validateProfileName(`  ${'á'.repeat(59)}🥋  `)).toBeUndefined();
  });

  it('rn017 is taken when another profile has it without case and accents, "Principal" included', () => {
    expect(isNameTaken('perfil do senséi', PROFILES)).toBe(true);
    expect(isNameTaken('  PERFIL DE VERAO ', PROFILES)).toBe(true);
    expect(isNameTaken('principal', PROFILES)).toBe(true);
    // The main one counts even when the list lacks it (the API always has it).
    expect(isNameTaken('PRÍNCIPAL', [SENSEI])).toBe(true);
    // Folded as the API folds it (`fold_name`): "ß" is "ss".
    expect(isNameTaken('Straße', [{ ...SENSEI, name: 'STRASSE' }])).toBe(true);
    expect(isNameTaken('Perfil de inverno', PROFILES)).toBe(false);
    // Its own name, in another case or accents, is its own.
    expect(isNameTaken('PERFIL DO SENSÉI', PROFILES, SENSEI.id)).toBe(false);
    expect(isNameTaken('perfil de verão', PROFILES, SENSEI.id)).toBe(true);
  });
});

describe('"Salvar" of "Renomear perfil"', () => {
  it('checks the name first: required, up to 60 characters, not the name of another profile', () => {
    expect(planRename('  ', SENSEI, PROFILES)).toEqual({
      kind: 'invalid',
      error: 'Informe o nome.',
    });
    expect(planRename('b'.repeat(61), SENSEI, PROFILES)).toEqual({
      kind: 'invalid',
      error: 'Use no máximo 60 caracteres.',
    });
    expect(planRename('Perfil de Verao', SENSEI, PROFILES)).toEqual({
      kind: 'invalid',
      error: NAME_TAKEN,
    });
    expect(planRename('PRINCIPAL', SENSEI, PROFILES)).toEqual({
      kind: 'invalid',
      error: NAME_TAKEN,
    });
  });

  it('sends nothing for the name exactly as it is (as opened, or as the list has it now)', () => {
    expect(planRename('Perfil do Sensei', SENSEI, PROFILES)).toEqual({ kind: 'unchanged' });
    expect(planRename('  Perfil do Sensei  ', SENSEI, PROFILES)).toEqual({ kind: 'unchanged' });
    // Another examiner renamed it while the dialog was open: either name is "as it is".
    const renamed = [MAIN_PROFILE, { ...SENSEI, name: 'Perfil da tarde' }];
    expect(planRename('Perfil da tarde', SENSEI, renamed)).toEqual({ kind: 'unchanged' });
    expect(planRename('Perfil do Sensei', SENSEI, renamed)).toEqual({ kind: 'unchanged' });
  });

  it('rn017 sends the name without spaces at the ends; its own name in another case or accents is a rename', () => {
    expect(planRename('  Perfil de inverno ', SENSEI, PROFILES)).toEqual({
      kind: 'send',
      input: { name: 'Perfil de inverno' },
    });
    expect(planRename('PERFIL DO SENSÉI', SENSEI, PROFILES)).toEqual({
      kind: 'send',
      input: { name: 'PERFIL DO SENSÉI' },
    });
  });

  it('tells the refusals about the name (in the field) from the others', () => {
    for (const error of [
      new ApiError(400, 'Campo obrigatório: Nome'),
      new ApiError(400, 'Nome: valor inválido'),
      new ApiError(400, 'Nome: máximo de 60 caracteres'),
      new ApiError(409, NAME_TAKEN),
    ]) {
      expect(isNameRefusal(error)).toBe(true);
      expect(isFinalRenameRefusal(error)).toBe(false);
    }
    for (const error of [
      new ApiError(400, 'Corpo da requisição inválido: envie um objeto JSON'),
      new ApiError(409, 'O perfil está sendo excluído'),
      new Error(NAME_TAKEN),
      null,
    ]) {
      expect(isNameRefusal(error)).toBe(false);
    }
  });

  it('rn017 tells the refusals no new try would change (only "Fechar") from the ones that may go again', () => {
    for (const error of [
      new ApiError(404, 'Perfil de requisitos não encontrado'),
      new ApiError(403, 'O nome do perfil principal não pode ser alterado'),
      new ApiError(409, 'O perfil está sendo excluído'),
    ]) {
      expect(isFinalRenameRefusal(error)).toBe(true);
    }
    for (const error of [
      new ApiError(
        409,
        'Os perfis de requisitos estão sendo alterados por outra pessoa. Tente de novo.',
      ),
      new ApiError(503, 'Sistema ocupado no momento. Tente de novo em instantes.'),
      networkError(),
      new Error('Perfil de requisitos não encontrado'),
    ]) {
      expect(isFinalRenameRefusal(error)).toBe(false);
      expect(isNameRefusal(error)).toBe(false);
    }
  });
});

describe('a rename of the session and the late reads (#144)', () => {
  it('a read that started before the 200 keeps the new name, with the rest as read; one after it goes in as read', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    const before = profileClock();
    vi.advanceTimersByTime(100);
    recordRenamedProfile(session, { ...SUMMER, name: 'Perfil de inverno' });
    const late = { ...SUMMER, copied_items: 16 };
    expect(settleRenamedProfile(session, late, before)).toEqual({
      ...late,
      name: 'Perfil de inverno',
    });
    // At the same moment as the 200: it may have been read before it.
    expect(settleRenamedProfile(session, late, profileClock()).name).toBe('Perfil de inverno');
    vi.advanceTimersByTime(1);
    // Read after the 200: another examiner may have renamed it again.
    const after = { ...SUMMER, name: 'Perfil de outono' };
    expect(settleRenamedProfile(session, after, profileClock())).toBe(after);
    // Other profiles and other sessions are not touched.
    expect(settleRenamedProfile(session, SENSEI, before)).toBe(SENSEI);
    expect(settleRenamedProfile(new QueryClient(), late, before)).toBe(late);
  });

  it('the records follow the monotonic clock, not a change of the system clock', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    const startedAt = profileClock();
    vi.advanceTimersByTime(50);
    recordRenamedProfile(session, { ...SENSEI, name: 'Alfa' });
    // The system clock goes back an hour: a read started before the 200 is still before it.
    vi.setSystemTime(new Date(2026, 11, 11, 9));
    expect(settleRenamedProfile(session, SENSEI, startedAt).name).toBe('Alfa');
  });

  it('a resume recorded before the rename stands in for a late read under the new name', () => {
    vi.useFakeTimers(PROFILE_FAKE_CLOCK);
    const session = new QueryClient();
    const startedAt = profileClock();
    vi.advanceTimersByTime(10);
    recordResumedCopy(session, SUMMER);
    vi.advanceTimersByTime(10);
    recordRenamedProfile(session, { ...SUMMER, name: 'Perfil de inverno' });
    const stalled = { ...SUMMER, copy_stalled: true };
    // The cache no longer has it: the resume stands in for the read, with the new name.
    expect(settleResumedCopy(session, stalled, undefined, startedAt).name).toBe(
      'Perfil de inverno',
    );
  });

  it('the profile goes where the API lists it under its new name; in its place when the name is the same', () => {
    const list = [MAIN_PROFILE, SUMMER, SENSEI];
    expect(withProfileUpdate(list, { ...SENSEI, name: 'Alfa' }).map((p) => p.name)).toEqual([
      'Principal',
      'Alfa',
      'Perfil de verão',
    ]);
    expect(withProfileUpdate(list, { ...SUMMER, name: 'Zeta' }).map((p) => p.name)).toEqual([
      'Principal',
      'Perfil do Sensei',
      'Zeta',
    ]);
    const progress = { ...SUMMER, copied_items: 16 };
    expect(withProfileUpdate(list, progress)).toEqual([MAIN_PROFILE, progress, SENSEI]);
    // A profile the list no longer has is not brought back.
    expect(withProfileUpdate([MAIN_PROFILE, SENSEI], progress)).toEqual([MAIN_PROFILE, SENSEI]);
  });

  it('a list read with a name the screen keeps: that profile moves to its place, the rest keeps the order read', () => {
    const listed = [MAIN_PROFILE, { ...SENSEI, name: 'Beta' }, { ...SUMMER, name: 'Gama' }];
    expect(placeRenamed(listed, listed)).toEqual(listed);
    const settled = [MAIN_PROFILE, { ...SENSEI, name: 'Delta' }, { ...SUMMER, name: 'Alfa' }];
    expect(placeRenamed(listed, settled).map((p) => p.name)).toEqual([
      'Principal',
      'Alfa',
      'Delta',
    ]);
  });
});
