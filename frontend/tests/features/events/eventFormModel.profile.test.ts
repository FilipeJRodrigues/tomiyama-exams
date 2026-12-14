/**
 * The requirement profile in the event form model (§ 6.5, § 3.4, RN016; #144, step 4d-2b): the
 * values (the main one on a new event, the event's own on an edit), the bodies (`profile_id` only
 * when it is not the main one on a `POST`, only when changed on a `PUT`), the options of the
 * select (the ready profiles, in the order of the API, with the current value always among them),
 * the refusals shown in the field and the field of each refusal for the focus after it.
 */
import { describe, expect, it } from 'vitest';

import { ApiError } from '../../../src/api/client';
import {
  MSG_EVENT_PROFILE_COPYING,
  MSG_EVENT_PROFILE_DELETING,
  MSG_EVENT_PROFILE_LOCKED,
  MSG_PROFILE_NOT_FOUND,
} from '../../../src/api/queries';
import { MAIN_PROFILE, type RequirementProfile } from '../../../src/api/types';
import {
  FIELD_ORDER,
  UNKNOWN_PROFILE_LABEL,
  createInputOf,
  eventValuesOf,
  firstInvalidField,
  isProfileRefusal,
  isReadyProfile,
  newEventValues,
  profileChoiceLabel,
  profileChoices,
  refusedField,
  updateInputOf,
} from '../../../src/features/events/eventFormModel';
import { makeEvent } from './helpers';

const SENSEI = 'perfil-sensei';
const SUMMER = 'perfil-verao';
const GOING = 'perfil-saindo';

function profile(id: string, name: string, fields: Partial<RequirementProfile> = {}) {
  return {
    ...MAIN_PROFILE,
    id,
    name,
    is_main: false,
    source_profile_id: 'main',
    ...fields,
  } satisfies RequirementProfile;
}

/** The profiles in the order of the API: the main one first, then by name. */
const LISTED: readonly RequirementProfile[] = [
  MAIN_PROFILE,
  profile(GOING, 'Perfil antigo', { status: 'DELETING' }),
  profile(SUMMER, 'Perfil de verão', { status: 'COPYING', copied_items: 8, total_items: 40 }),
  profile(SENSEI, 'Perfil do Sensei'),
];

describe('event form model, requirement profile (#144)', () => {
  it('rn016 a new event starts on the main profile; an edit on the event’s own', () => {
    expect(newEventValues().profileId).toBe('main');
    expect(eventValuesOf(makeEvent('a', { profile_id: SENSEI })).profileId).toBe(SENSEI);
    // An event read without a profile (an API from before the profiles) is the main one's.
    expect(eventValuesOf(makeEvent('a')).profileId).toBe('main');
    expect(eventValuesOf(makeEvent('a', { profile_id: '' })).profileId).toBe('main');
  });

  it('rn016 the POST carries profile_id only for a profile other than the main one', () => {
    const values = { ...newEventValues(), name: ' Exame ', examDate: '2027-03-20' };
    expect(createInputOf(values)).toEqual({
      name: 'Exame',
      exam_date: '2027-03-20',
      status: 'OPEN',
    });
    expect(createInputOf({ ...values, profileId: SENSEI })).toEqual({
      name: 'Exame',
      exam_date: '2027-03-20',
      status: 'OPEN',
      profile_id: SENSEI,
    });
  });

  it('rn016 the PUT carries profile_id only when changed from the loaded one', () => {
    const loaded = eventValuesOf(makeEvent('a', { name: 'Exame', profile_id: SENSEI }));
    // Not changed: the name alone (another examiner's change of profile is not undone).
    expect(updateInputOf(loaded, loaded)).toEqual({ name: 'Exame' });
    // Changed.
    expect(updateInputOf({ ...loaded, profileId: 'main' }, loaded)).toEqual({
      name: 'Exame',
      profile_id: 'main',
    });
    // Changed and chosen back: not changed.
    const back = { ...loaded, profileId: 'main' };
    expect(updateInputOf({ ...back, profileId: SENSEI }, loaded)).toEqual({ name: 'Exame' });
    // With the status too.
    expect(updateInputOf({ ...loaded, status: 'CLOSED', profileId: 'main' }, loaded)).toEqual({
      name: 'Exame',
      status: 'CLOSED',
      profile_id: 'main',
    });
    // A main-profile event moved to another one.
    const onMain = eventValuesOf(makeEvent('b', { name: 'Exame' }));
    expect(updateInputOf({ ...onMain, profileId: SENSEI }, onMain)).toEqual({
      name: 'Exame',
      profile_id: SENSEI,
    });
  });

  it('offers only the ready profiles, in the order of the API, the main one as "Principal"', () => {
    expect(profileChoices(LISTED, 'main')).toEqual([
      { value: 'main', label: 'Principal' },
      { value: SENSEI, label: 'Perfil do Sensei' },
    ]);
    expect(profileChoices(LISTED, SENSEI)).toEqual([
      { value: 'main', label: 'Principal' },
      { value: SENSEI, label: 'Perfil do Sensei' },
    ]);
  });

  it('keeps the current value among the options when it is not a ready one, at the end', () => {
    // The event's own profile not ready (it should not happen): with its state.
    expect(profileChoices(LISTED, SUMMER)).toEqual([
      { value: 'main', label: 'Principal' },
      { value: SENSEI, label: 'Perfil do Sensei' },
      { value: SUMMER, label: 'Perfil de verão (copiando)' },
    ]);
    expect(profileChoices(LISTED, GOING).at(-1)).toEqual({
      value: GOING,
      label: 'Perfil antigo (excluindo)',
    });
    // Not in the list: the name it had when chosen, or the generic label.
    const gone = profile('perfil-sumiu', 'Perfil sumido');
    expect(profileChoices(LISTED, gone.id, gone).at(-1)).toEqual({
      value: gone.id,
      label: 'Perfil sumido',
    });
    expect(profileChoices(LISTED, 'outro').at(-1)).toEqual({
      value: 'outro',
      label: UNKNOWN_PROFILE_LABEL,
    });
  });

  it('while the profiles load (or after their load failed), only the current value', () => {
    expect(profileChoices(undefined, 'main')).toEqual([{ value: 'main', label: 'Principal' }]);
    expect(profileChoices(undefined, SENSEI)).toEqual([
      { value: SENSEI, label: 'Perfil atual do evento' },
    ]);
    expect(profileChoiceLabel(SENSEI, LISTED)).toBe('Perfil do Sensei');
    expect(profileChoiceLabel('main', undefined)).toBe('Principal');
  });

  it('knows whether a profile is ready only once the profiles are read', () => {
    expect(isReadyProfile(LISTED, SENSEI)).toBe(true);
    expect(isReadyProfile(LISTED, SUMMER)).toBe(false);
    expect(isReadyProfile(LISTED, GOING)).toBe(false);
    expect(isReadyProfile(LISTED, 'perfil-sumiu')).toBe(false);
    expect(isReadyProfile(undefined, SENSEI)).toBeUndefined();
  });

  it('the refusals of the profile show in its field; the others do not', () => {
    for (const refusal of [
      new ApiError(404, MSG_PROFILE_NOT_FOUND),
      new ApiError(409, MSG_EVENT_PROFILE_COPYING),
      new ApiError(409, MSG_EVENT_PROFILE_DELETING),
      new ApiError(409, MSG_EVENT_PROFILE_LOCKED),
      new ApiError(400, 'Perfil: valor inválido'),
      new ApiError(400, 'Perfil: máximo de 64 caracteres'),
    ]) {
      expect(isProfileRefusal(refusal), refusal.message).toBe(true);
    }
    for (const other of [
      new ApiError(404, 'Evento não encontrado'),
      new ApiError(409, 'Outra alteração está em andamento. Tente de novo.'),
      new ApiError(400, 'Nome: máximo de 80 caracteres'),
      new ApiError(403, 'Esta área é dos examinadores'),
      new Error(MSG_PROFILE_NOT_FOUND),
      null,
    ]) {
      expect(isProfileRefusal(other)).toBe(false);
    }
  });

  it('rn016 the field of each refusal, for the focus after it; none for the others ("Salvar")', () => {
    for (const refusal of [
      new ApiError(404, MSG_PROFILE_NOT_FOUND),
      new ApiError(409, MSG_EVENT_PROFILE_COPYING),
      new ApiError(409, MSG_EVENT_PROFILE_DELETING),
      new ApiError(409, MSG_EVENT_PROFILE_LOCKED),
      new ApiError(400, 'Perfil: valor inválido'),
    ]) {
      expect(refusedField(refusal), refusal.message).toBe('profileId');
    }
    const fields: readonly (readonly [string, string])[] = [
      ['Campo obrigatório: Nome', 'name'],
      ['Nome: máximo de 80 caracteres', 'name'],
      ['Nome: valor inválido', 'name'],
      ['Campo obrigatório: Data do exame', 'examDate'],
      ['Data do exame: data inválida (use AAAA-MM-DD)', 'examDate'],
      ['Situação: valor inválido', 'status'],
    ];
    for (const [message, field] of fields) {
      expect(refusedField(new ApiError(400, message)), message).toBe(field);
    }
    for (const other of [
      new ApiError(409, 'Outra alteração está em andamento. Tente de novo.'),
      new ApiError(
        409,
        'Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro.',
      ),
      new ApiError(503, 'Sistema ocupado no momento. Tente de novo em instantes.'),
      new ApiError(404, 'Evento não encontrado'),
      new ApiError(403, 'Esta área é dos examinadores'),
      // The date never goes on an edit; nothing on the screen to fix: "Salvar".
      new ApiError(400, 'A data do evento não pode ser alterada'),
      // Only the API's 400: the same text with another status is not about the field.
      new ApiError(409, 'Nome: máximo de 80 caracteres'),
      new ApiError(400, 'Nomear: outro campo'),
      new Error('Nome: máximo de 80 caracteres'),
      null,
      undefined,
    ]) {
      expect(refusedField(other)).toBeUndefined();
    }
  });

  it('the profile is the last field on the screen', () => {
    expect(FIELD_ORDER).toEqual(['name', 'examDate', 'status', 'profileId']);
    expect(firstInvalidField({ profileId: 'x', status: 'y' })).toBe('status');
    expect(firstInvalidField({ profileId: 'x' })).toBe('profileId');
  });
});
