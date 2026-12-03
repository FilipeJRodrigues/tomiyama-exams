/** Texts and states of the requirement profiles on the requirements screen (§ 6.5, #144). */
import { describe, expect, it } from 'vitest';

import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import {
  COPYING_READ_ONLY,
  DELETING_READ_ONLY,
  MAIN_READ_ONLY,
  copyingLabel,
  profileOptionLabel,
  profileSeal,
  profileState,
  readOnlyReason,
} from '../../../src/features/requirements/profileText';

function profile(fields: Partial<RequirementProfile>): RequirementProfile {
  return {
    ...MAIN_PROFILE,
    id: 'perfil-1',
    name: 'Perfil do Sensei',
    is_main: false,
    source_profile_id: 'main',
    ...fields,
  };
}

const ready = profile({});
const copying = profile({ status: 'COPYING', copied_items: 300, total_items: 692 });
const copyStalled = profile({ status: 'COPYING', copy_stalled: true });
const deleting = profile({ status: 'DELETING' });
const deleteStalled = profile({ status: 'DELETING', delete_stalled: true });

describe('requirement profile texts', () => {
  it('tells the state of each profile', () => {
    expect(profileState(MAIN_PROFILE)).toBe('main');
    expect(profileState(ready)).toBe('ready');
    expect(profileState(copying)).toBe('copying');
    expect(profileState(copyStalled)).toBe('copyStalled');
    expect(profileState(deleting)).toBe('deleting');
    expect(profileState(deleteStalled)).toBe('deleteStalled');
  });

  it('seals the main profile and the copy or deletion going on or stalled (§ 6.5)', () => {
    expect(profileSeal(MAIN_PROFILE)).toBe('Principal');
    expect(profileSeal(ready)).toBeNull();
    expect(profileSeal(copying)).toBe('Copiando… (300 de 692)');
    expect(profileSeal(copyStalled)).toBe('Cópia parada');
    expect(profileSeal(deleting)).toBe('Excluindo…');
    expect(profileSeal(deleteStalled)).toBe('Exclusão parada');
  });

  it('shows the progress of the copy once the API has it', () => {
    expect(copyingLabel(profile({ status: 'COPYING', copied_items: 0, total_items: 692 }))).toBe(
      'Copiando… (0 de 692)',
    );
    expect(copyingLabel(profile({ status: 'COPYING', copied_items: null, total_items: 5 }))).toBe(
      'Copiando… (0 de 5)',
    );
    expect(copyingLabel(profile({ status: 'COPYING' }))).toBe('Copiando…');
  });

  it('names the options with the state when the profile is not ready, without the progress', () => {
    expect(profileOptionLabel(MAIN_PROFILE)).toBe('Principal');
    expect(profileOptionLabel(ready)).toBe('Perfil do Sensei');
    expect(profileOptionLabel(copying)).toBe('Perfil do Sensei (copiando)');
    expect(profileOptionLabel(copyStalled)).toBe('Perfil do Sensei (cópia parada)');
    expect(profileOptionLabel(deleting)).toBe('Perfil do Sensei (excluindo)');
    expect(profileOptionLabel(deleteStalled)).toBe('Perfil do Sensei (exclusão parada)');
  });

  it('rn017 the main profile is read only for who is not the master; a copy or a deletion for everyone', () => {
    expect(readOnlyReason(MAIN_PROFILE, false)).toBe(MAIN_READ_ONLY);
    expect(MAIN_READ_ONLY).toBe(
      'Somente leitura: só o administrador master altera o perfil principal.',
    );
    expect(readOnlyReason(MAIN_PROFILE, true)).toBeNull();
    expect(readOnlyReason(ready, false)).toBeNull();
    expect(readOnlyReason(ready, true)).toBeNull();
    for (const isMaster of [false, true]) {
      expect(readOnlyReason(copying, isMaster)).toBe(COPYING_READ_ONLY);
      expect(readOnlyReason(copyStalled, isMaster)).toBe(COPYING_READ_ONLY);
      expect(readOnlyReason(deleting, isMaster)).toBe(DELETING_READ_ONLY);
      expect(readOnlyReason(deleteStalled, isMaster)).toBe(DELETING_READ_ONLY);
    }
  });
});
