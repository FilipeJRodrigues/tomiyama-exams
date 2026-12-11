/**
 * Values, client checks and API body of "Novo perfil" and "Renomear perfil" (§ 6.5, § 3.2.1,
 * #144).
 *
 * The checks here are a convenience: the API validates the same fields, and decides what only it
 * knows (a name already used, without case and accents; the source gone, copying or being
 * deleted; the limit of 3 profiles; the profile gone or being deleted). Its message is the one
 * that counts (shown in the dialog).
 */
import { ApiError } from '../../api/client';
import {
  MSG_DELETE_COPY_IN_PROGRESS,
  MSG_PROFILE_DELETING,
  MSG_PROFILE_IN_USE,
  MSG_PROFILE_IS_COPY_SOURCE,
  MSG_PROFILE_NAME_TAKEN,
} from '../../api/queries';
import {
  MAIN_PROFILE,
  MAIN_PROFILE_ID,
  type RequirementProfile,
  type RequirementProfileCreateInput,
  type RequirementProfileRenameInput,
} from '../../api/types';
import { foldName } from '../../lib/text';

/** `MAX_PROFILE_NAME` of `domain/requirement_profiles.py`. */
export const MAX_PROFILE_NAME_LENGTH = 60;

export interface ProfileFormValues {
  name: string;
  /** The profile to copy: the main one unless another is chosen. */
  sourceId: string;
}

export type ProfileField = keyof ProfileFormValues;
export type ProfileFormErrors = Partial<Record<ProfileField, string>>;

/** Order of the fields on the screen (the focus goes to the first invalid one). */
const FIELD_ORDER: readonly ProfileField[] = ['name', 'sourceId'];

export const NEW_PROFILE_VALUES: ProfileFormValues = { name: '', sourceId: MAIN_PROFILE_ID };

/** Python counts code points, not UTF-16 units: the same limit as the API. */
function lengthOf(text: string): number {
  return Array.from(text).length;
}

/** The error of a profile name in pt-BR (required, up to 60 characters), if any. */
export function validateProfileName(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return 'Informe o nome.';
  if (lengthOf(trimmed) > MAX_PROFILE_NAME_LENGTH) {
    return `Use no máximo ${String(MAX_PROFILE_NAME_LENGTH)} caracteres.`;
  }
  return undefined;
}

/** Field errors in pt-BR, empty when the form can be sent. */
export function validateProfileForm(values: ProfileFormValues): ProfileFormErrors {
  const name = validateProfileName(values.name);
  return name === undefined ? {} : { name };
}

export function firstInvalidField(errors: ProfileFormErrors): ProfileField | undefined {
  return FIELD_ORDER.find((field) => errors[field]);
}

/** Body of `POST /requirement-profiles`: the name without spaces at the ends, and the source. */
export function profileInputOf(values: ProfileFormValues): RequirementProfileCreateInput {
  return { name: values.name.trim(), source_profile_id: values.sourceId };
}

/**
 * The sources offered: the ready profiles, in the order of the API (a profile copying or being
 * deleted cannot be copied). The one chosen stays among them even if it stopped being ready
 * meanwhile (a reload of the profiles): the choice is never changed behind the user's back, and
 * the API says why it cannot be copied.
 */
export function sourceOptions(
  profiles: readonly RequirementProfile[],
  chosen: RequirementProfile,
): RequirementProfile[] {
  const ready = profiles.filter((profile) => profile.status === 'READY');
  if (ready.some((profile) => profile.id === chosen.id)) return ready;
  const current = profiles.find((profile) => profile.id === chosen.id) ?? chosen;
  return [...ready, current];
}

/** A refusal of the API about the source (not found, copying, being deleted, invalid). */
export function isSourceRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.message.startsWith('Perfil de origem') || error.message.startsWith('O perfil de origem'))
  );
}

/**
 * Whether another profile has this name, without case and accents as the API compares them
 * (`foldName`, its `fold_name`): "perfil do senséi" is the name of "Perfil do Sensei", and
 * "Principal" (in any case) is the main one's. The profile `exceptId` does not count: its own name
 * in another case or accents is still its own.
 */
export function isNameTaken(
  name: string,
  profiles: readonly RequirementProfile[],
  exceptId?: string,
): boolean {
  const folded = foldName(name.trim());
  return [MAIN_PROFILE, ...profiles].some(
    (profile) => profile.id !== exceptId && foldName(profile.name) === folded,
  );
}

/** What "Salvar" of "Renomear perfil" does with the name typed. */
export type RenamePlan =
  | { kind: 'invalid'; error: string }
  | { kind: 'unchanged' }
  | { kind: 'send'; input: RequirementProfileRenameInput };

/**
 * "Salvar" of "Renomear perfil" (§ 6.5, #144): the checks of the name (required, up to 60
 * characters, not the name of another profile as the screen has them), or nothing to send when
 * the name is exactly the profile's (as the dialog opened with it, or as the list has it now: the
 * dialog just closes), or the body of `PUT /requirement-profiles/{id}`, the name without spaces
 * at the ends. Another case or accents of its own name is a rename.
 */
export function planRename(
  name: string,
  profile: RequirementProfile,
  profiles: readonly RequirementProfile[],
): RenamePlan {
  const error = validateProfileName(name);
  if (error !== undefined) return { kind: 'invalid', error };
  const trimmed = name.trim();
  const current = profiles.find((item) => item.id === profile.id)?.name;
  if (trimmed === profile.name || trimmed === current) return { kind: 'unchanged' };
  if (isNameTaken(trimmed, profiles, profile.id)) {
    return { kind: 'invalid', error: MSG_PROFILE_NAME_TAKEN };
  }
  return { kind: 'send', input: { name: trimmed } };
}

/**
 * A refusal of a rename about the name: a field error of the API (400 "Campo obrigatório: Nome",
 * "Nome: …") or a name another profile has (409). Shown in the field; a new try may go.
 */
export function isNameRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 409) return error.message === MSG_PROFILE_NAME_TAKEN;
  return (
    error.status === 400 &&
    (error.message === 'Campo obrigatório: Nome' || error.message.startsWith('Nome:'))
  );
}

/**
 * A refusal of a rename that no new try would change: the profile is gone (404), is the main one
 * (403) or is being deleted (409). The dialog shows the message and only "Fechar".
 */
export function isFinalRenameRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 404 || error.status === 403) return true;
  return error.status === 409 && error.message === MSG_PROFILE_DELETING;
}

/** The 409s of `DELETE /requirement-profiles/{id}` that say why the profile is not deleted. */
const FINAL_DELETE_CONFLICTS: ReadonlySet<string> = new Set([
  MSG_PROFILE_IN_USE,
  MSG_DELETE_COPY_IN_PROGRESS,
  MSG_PROFILE_IS_COPY_SOURCE,
]);

/**
 * A refusal of "Excluir perfil" that no new try would change (§ 6.5, RN017): an event uses the
 * profile, its copy goes on or another profile is being copied from it (409), the profile is gone
 * (404) or is the main one (403). The dialog shows the message and only "Fechar". Any other (the
 * profiles being changed by another person, the system busy, no connection) leaves "Excluir
 * perfil" for a new try.
 */
export function isFinalDeleteRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 404 || error.status === 403) return true;
  return error.status === 409 && FINAL_DELETE_CONFLICTS.has(error.message);
}
