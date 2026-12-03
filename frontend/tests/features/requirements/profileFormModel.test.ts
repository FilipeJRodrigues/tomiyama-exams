/**
 * "Novo perfil" form (§ 6.5, § 3.2.1, #144): the client checks (a convenience; the API decides),
 * the body of `POST /requirement-profiles` and the sources offered (the ready profiles).
 */
import { describe, expect, it } from 'vitest';

import { ApiError } from '../../../src/api/client';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import {
  NEW_PROFILE_VALUES,
  firstInvalidField,
  isSourceRefusal,
  profileInputOf,
  sourceOptions,
  validateProfileForm,
} from '../../../src/features/requirements/profileFormModel';
import { initialMockProfiles } from '../../../src/mocks/data';

const [SENSEI, SUMMER] = initialMockProfiles as [RequirementProfile, RequirementProfile];

describe('"Novo perfil" form', () => {
  it('starts blank, copying the main profile', () => {
    expect(NEW_PROFILE_VALUES).toEqual({ name: '', sourceId: 'main' });
  });

  it('asks for the name, up to 60 characters counted as the API counts them', () => {
    expect(validateProfileForm({ name: '', sourceId: 'main' })).toEqual({
      name: 'Informe o nome.',
    });
    expect(validateProfileForm({ name: '   ', sourceId: 'main' })).toEqual({
      name: 'Informe o nome.',
    });
    expect(validateProfileForm({ name: 'a'.repeat(61), sourceId: 'main' })).toEqual({
      name: 'Use no máximo 60 caracteres.',
    });
    // Spaces at the ends do not count; accents and emoji count as one character each.
    expect(validateProfileForm({ name: `  ${'á'.repeat(59)}🥋  `, sourceId: 'main' })).toEqual({});
    expect(firstInvalidField({ name: 'Informe o nome.' })).toBe('name');
    expect(firstInvalidField({})).toBeUndefined();
  });

  it('sends the name without spaces at the ends and the source chosen', () => {
    expect(profileInputOf({ name: '  Perfil de inverno ', sourceId: 'main' })).toEqual({
      name: 'Perfil de inverno',
      source_profile_id: 'main',
    });
    expect(profileInputOf({ name: 'Cópia', sourceId: SENSEI.id })).toEqual({
      name: 'Cópia',
      source_profile_id: SENSEI.id,
    });
  });

  it('offers the ready profiles as sources, in the order given; one copying or being deleted is out', () => {
    const deleting = { ...SENSEI, id: 'excluindo', name: 'Excluindo', status: 'DELETING' as const };
    const options = sourceOptions([MAIN_PROFILE, SUMMER, SENSEI, deleting], MAIN_PROFILE);
    expect(options.map((profile) => profile.name)).toEqual(['Principal', 'Perfil do Sensei']);
  });

  it('keeps the source chosen among the options when it stops being ready, as the list has it now', () => {
    const deleting = { ...SENSEI, status: 'DELETING' as const };
    expect(sourceOptions([MAIN_PROFILE, deleting], SENSEI)).toEqual([MAIN_PROFILE, deleting]);
    // Gone from the list: as it was when chosen.
    expect(sourceOptions([MAIN_PROFILE], SENSEI)).toEqual([MAIN_PROFILE, SENSEI]);
  });

  it('tells a refusal about the source from the others', () => {
    for (const message of [
      'Perfil de origem não encontrado',
      'O perfil de origem está sendo excluído. Escolha outro perfil.',
      'O perfil de origem ainda está sendo copiado. Aguarde o fim da cópia.',
      'Perfil de origem: valor inválido',
    ]) {
      expect(isSourceRefusal(new ApiError(409, message))).toBe(true);
    }
    for (const error of [
      new ApiError(409, 'Já existe um perfil de requisitos com este nome'),
      new ApiError(
        409,
        'Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro.',
      ),
      new Error('Perfil de origem não encontrado'),
    ]) {
      expect(isSourceRefusal(error)).toBe(false);
    }
  });
});
