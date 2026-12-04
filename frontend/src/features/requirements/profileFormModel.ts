/**
 * Values, client checks and API body of "Novo perfil" (§ 6.5, § 3.2.1, #144).
 *
 * The checks here are a convenience: the API validates the same fields, and decides what only it
 * knows (a name already used, without case and accents; the source gone, copying or being
 * deleted; the limit of 3 profiles). Its message is the one that counts (shown in the dialog).
 */
import { ApiError } from '../../api/client';
import {
  MAIN_PROFILE_ID,
  type RequirementProfile,
  type RequirementProfileCreateInput,
} from '../../api/types';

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

/** Field errors in pt-BR, empty when the form can be sent. */
export function validateProfileForm(values: ProfileFormValues): ProfileFormErrors {
  const name = values.name.trim();
  if (!name) return { name: 'Informe o nome.' };
  if (lengthOf(name) > MAX_PROFILE_NAME_LENGTH) {
    return { name: `Use no máximo ${String(MAX_PROFILE_NAME_LENGTH)} caracteres.` };
  }
  return {};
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
