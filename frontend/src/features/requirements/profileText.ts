/**
 * Texts and states of the requirement profiles on the requirements screen (§ 3.2.1, § 6.5,
 * #144). They only show what the API sent: who may change the items is checked again by the
 * API (RN017), and its message is the one shown on a refusal.
 */
import type { RequirementProfile } from '../../api/types';
import { MAX_PROFILE_NAME_LENGTH } from './profileFormModel';

/** What the screen shows of a profile: the main one, ready, or a copy or deletion going on. */
export type ProfileState =
  'main' | 'ready' | 'copying' | 'copyStalled' | 'deleting' | 'deleteStalled';

export function profileState(profile: RequirementProfile): ProfileState {
  if (profile.status === 'COPYING') return profile.copy_stalled ? 'copyStalled' : 'copying';
  if (profile.status === 'DELETING') return profile.delete_stalled ? 'deleteStalled' : 'deleting';
  return profile.is_main ? 'main' : 'ready';
}

/** The seal of the main profile (§ 6.5). */
export const MAIN_PROFILE_SEAL = 'Principal';

/** Why the main profile is read only for an examiner who is not the admin master (RN017). */
export const MAIN_READ_ONLY =
  'Somente leitura: só o administrador master altera o perfil principal.';
/** Why a profile copying is read only (§ 3.2.1). */
export const COPYING_READ_ONLY = 'Somente leitura até o fim da cópia.';
/** Why a profile being deleted is read only (§ 3.2.1). */
export const DELETING_READ_ONLY = 'Somente leitura: o perfil está sendo excluído.';

/**
 * The most profiles there may be, the main one included (§ 3.2.1, `MAX_PROFILES` of the API). A
 * list of profiles that long means "Novo perfil" would be refused: the screen says so up front.
 * The API still decides: a list out of date gets its 409 in the dialog.
 */
export const MAX_REQUIREMENT_PROFILES = 3;
/** Why "Novo perfil" is not offered with 3 profiles: the 409 of the API, word for word (§ 6.5). */
export const PROFILE_LIMIT_REASON =
  'Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro.';

/** The notice once "Novo perfil" worked: the screen shows the new profile, copying. */
export function profileCreatedNotice(profile: RequirementProfile): string {
  return `Perfil “${profile.name}” criado.`;
}

/**
 * Whether "Renomear" is offered for the profile shown (§ 6.5, § 3.2.1): any profile but the main
 * one, also while it copies (the copy going on or stalled), never one being deleted. The API
 * checks it again.
 */
export function canRename(profile: RequirementProfile): boolean {
  return !profile.is_main && profile.status !== 'DELETING';
}

/** The title of the dialog that renames the profile shown (§ 6.5). */
export const RENAME_PROFILE_TITLE = 'Renomear perfil';
/** The title of a refusal of the rename (403: "Sem permissão"). */
export const RENAME_FAILURE_TITLE = 'Não foi possível renomear o perfil';
/** The description of the name field of "Novo perfil" and "Renomear perfil". */
export const PROFILE_NAME_HINT = `Até ${String(MAX_PROFILE_NAME_LENGTH)} caracteres, sem repetir o nome de outro perfil.`;

/** The notice once "Renomear perfil" worked: the profile stays chosen, under its new name. */
export function profileRenamedNotice(profile: RequirementProfile): string {
  return `Perfil renomeado para “${profile.name}”.`;
}

/** The notice once "Retomar cópia" worked: the copy goes on again. */
export function copyResumedNotice(profile: RequirementProfile): string {
  return `Cópia do perfil “${profile.name}” retomada.`;
}

/** The title of a refusal of "Retomar cópia", under the select. */
export const RESUME_COPY_FAILURE_TITLE = 'Não foi possível retomar a cópia';

/**
 * Whether "Excluir" is offered for the profile shown (§ 6.5, § 3.2.1): any profile but the main
 * one, ready or with its copy stalled (deleting it is how the place of a copy that does not move
 * is freed); never while its copy goes on, nor once it is being deleted. The API checks it again,
 * with what only it knows (an event that uses the profile, a copy made from it: RN017).
 */
export function canDelete(profile: RequirementProfile): boolean {
  if (profile.is_main) return false;
  return profile.status === 'READY' || (profile.status === 'COPYING' && profile.copy_stalled);
}

/**
 * Whether the screen reads the profile shown again every few seconds: its copy or its deletion
 * goes on (not stalled), and its progress or its end are to be seen.
 */
export function isProfileMoving(profile: RequirementProfile): boolean {
  if (profile.status === 'COPYING') return !profile.copy_stalled;
  if (profile.status === 'DELETING') return !profile.delete_stalled;
  return false;
}

/** The title of the dialog that deletes the profile shown, and of its button (§ 6.5). */
export const DELETE_PROFILE_TITLE = 'Excluir perfil';
/** The title of a refusal of the deletion (403: "Sem permissão"). */
export const DELETE_PROFILE_FAILURE_TITLE = 'Não foi possível excluir o perfil';
/** The title of a refusal of "Retomar exclusão", under the select. */
export const RESUME_DELETION_FAILURE_TITLE = 'Não foi possível retomar a exclusão';

/** The question of "Excluir perfil": the items go with it, for good. */
export function deleteProfileQuestion(profile: RequirementProfile): string {
  return `Excluir o perfil “${profile.name}”? Os requisitos dele serão apagados, e isso não pode ser desfeito.`;
}

/**
 * The notice once the API took the deletion (202): the profile shows "Excluindo…". When the 202
 * already says the deletion is stalled (the API could not start it, "Exclusão parada"), it was
 * only asked for, not started.
 */
export function deletionStartedNotice(profile: RequirementProfile): string {
  const done = profile.delete_stalled ? 'pedida' : 'iniciada';
  return `Exclusão do perfil “${profile.name}” ${done}.`;
}

/**
 * The notice once "Retomar exclusão" got its 202: the deletion goes on again. When the 202 still
 * says it is stalled (a mark the API had not confirmed, whose start failed again), it was only
 * asked for again, as on the first `DELETE` (`deletionStartedNotice`).
 */
export function deletionResumedNotice(profile: RequirementProfile): string {
  if (profile.delete_stalled) return deletionStartedNotice(profile);
  return `Exclusão do perfil “${profile.name}” retomada.`;
}

/**
 * The notice once a deletion this session asked for ended (the profile left the list): a success,
 * not the warning of a profile deleted by someone else.
 */
export function profileDeletedNotice(profile: RequirementProfile): string {
  return `Perfil “${profile.name}” excluído.`;
}

/** "Copiando… (300 de 692)"; only "Copiando…" while the API has no progress yet. */
export function copyingLabel(profile: RequirementProfile): string {
  const { copied_items: copied, total_items: total } = profile;
  if (total === null) return 'Copiando…';
  return `Copiando… (${String(copied ?? 0)} de ${String(total)})`;
}

/**
 * The seal of the profile's state beside the select (§ 6.5): "Principal", the copy or the
 * deletion going on or stalled; none for a ready profile that is not the main one.
 */
export function profileSeal(profile: RequirementProfile): string | null {
  switch (profileState(profile)) {
    case 'main':
      return MAIN_PROFILE_SEAL;
    case 'copying':
      return copyingLabel(profile);
    case 'copyStalled':
      return 'Cópia parada';
    case 'deleting':
      return 'Excluindo…';
    case 'deleteStalled':
      return 'Exclusão parada';
    case 'ready':
      return null;
  }
}

/** The state in the option of the select, short and without the progress (it changes). */
const OPTION_STATES: Partial<Record<ProfileState, string>> = {
  copying: 'copiando',
  copyStalled: 'cópia parada',
  deleting: 'excluindo',
  deleteStalled: 'exclusão parada',
};

/** Option of the profile select: the name, with the state when it is not ready. */
export function profileOptionLabel(profile: RequirementProfile): string {
  const state = OPTION_STATES[profileState(profile)];
  return state ? `${profile.name} (${state})` : profile.name;
}

/**
 * Why the items of the profile are read only on the screen, or null when "Novo requisito",
 * "Editar" and "Excluir" are offered: the main profile is the admin master's; a profile copying
 * or being deleted keeps its items as they are (RN017).
 */
export function readOnlyReason(profile: RequirementProfile, isMaster: boolean): string | null {
  if (profile.status === 'COPYING') return COPYING_READ_ONLY;
  if (profile.status === 'DELETING') return DELETING_READ_ONLY;
  if (profile.is_main && !isMaster) return MAIN_READ_ONLY;
  return null;
}
