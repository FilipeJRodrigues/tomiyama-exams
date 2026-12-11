import { Alert, Button, Group, Modal, NativeSelect, Stack, TextInput } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useEffect, useId, useState, type Ref, type SubmitEvent } from 'react';

import { ApiError, errorMessage } from '../../api/client';
import {
  MAIN_PROFILE,
  MAIN_PROFILE_ID,
  type RequirementProfile,
  type RequirementProfileCreateInput,
} from '../../api/types';
import { focusIfLost } from '../exam/focus';
import {
  MAX_PROFILE_NAME_LENGTH,
  NEW_PROFILE_VALUES,
  firstInvalidField,
  isSourceRefusal,
  profileInputOf,
  sourceOptions,
  validateProfileForm,
  type ProfileField,
  type ProfileFormErrors,
  type ProfileFormValues,
} from './profileFormModel';
import { profileOptionLabel } from './profileText';

const TITLE = 'Novo perfil';

function apiErrorTitle(error: unknown): string {
  return error instanceof ApiError && error.status === 403
    ? 'Sem permissão'
    : 'Não foi possível criar o perfil';
}

interface FormProps {
  /** The profiles as the screen has them: the ready ones are the sources. */
  profiles: readonly RequirementProfile[];
  /** Error of the last API attempt (shown above the fields), or null. */
  error: unknown;
  saving: boolean;
  onSubmit: (input: RequirementProfileCreateInput) => void;
  onCancel: () => void;
}

/**
 * The fields of "Novo perfil": the name and the profile to copy (default: the main one). A
 * refusal of the API (a name already used, the source, the limit of 3 profiles) shows its message
 * above them.
 */
function NewProfileForm({ profiles, error, saving, onSubmit, onCancel }: FormProps) {
  const errorId = useId();
  const fieldPrefix = useId();
  const fieldId = (field: ProfileField) => `${fieldPrefix}-${field}`;
  const [values, setValues] = useState<ProfileFormValues>(NEW_PROFILE_VALUES);
  const [errors, setErrors] = useState<ProfileFormErrors>({});
  /** The source as it was when chosen: an option while chosen, even if it stops being ready. */
  const [chosenSource, setChosenSource] = useState<RequirementProfile>(
    () => profiles.find((profile) => profile.id === MAIN_PROFILE_ID) ?? MAIN_PROFILE,
  );
  const sources = sourceOptions(profiles, chosenSource);
  const hasApiError = error !== null && error !== undefined;

  // A refusal of the API: the send button was disabled while it went (a browser takes the focus
  // away from it), so a lost focus goes to the field the message is about (§ 6.7): the source,
  // or else the name. A focus the user has elsewhere stays.
  useEffect(() => {
    if (error === null || error === undefined) return;
    const field = isSourceRefusal(error) ? 'sourceId' : 'name';
    focusIfLost(document.getElementById(`${fieldPrefix}-${field}`));
  }, [error, fieldPrefix]);

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const found = validateProfileForm(values);
    setErrors(found);
    const invalid = firstInvalidField(found);
    if (invalid) {
      document.getElementById(fieldId(invalid))?.focus();
      return;
    }
    onSubmit(profileInputOf(values));
  };

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-label={TITLE}
      aria-describedby={hasApiError ? errorId : undefined}
    >
      <Stack gap="md">
        {hasApiError && (
          <Alert
            id={errorId}
            color="red"
            variant="light"
            role="alert"
            icon={<IconAlertCircle aria-hidden />}
            title={apiErrorTitle(error)}
          >
            {errorMessage(error)}
          </Alert>
        )}
        <TextInput
          id={fieldId('name')}
          label="Nome"
          description={`Até ${String(MAX_PROFILE_NAME_LENGTH)} caracteres, sem repetir o nome de outro perfil.`}
          required
          autoComplete="off"
          value={values.name}
          error={errors.name}
          onChange={(event) => {
            const { value } = event.currentTarget;
            setValues((current) => ({ ...current, name: value }));
            // The message goes away as soon as the field is edited; sending checks again.
            setErrors((current) => (current.name ? { ...current, name: undefined } : current));
          }}
          data-autofocus
        />
        <NativeSelect
          id={fieldId('sourceId')}
          label="Perfil de origem"
          description="O novo perfil começa com uma cópia de todos os itens deste perfil."
          required
          data={sources.map((profile) => ({
            value: profile.id,
            label: profileOptionLabel(profile),
          }))}
          value={values.sourceId}
          onChange={(event) => {
            const { value } = event.currentTarget;
            const source = sources.find((profile) => profile.id === value);
            if (!source) return;
            setChosenSource(source);
            setValues((current) => ({ ...current, sourceId: value }));
          }}
        />
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={onCancel} disabled={saving}>
            Cancelar
          </Button>
          <Button type="submit" loading={saving}>
            Criar perfil
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/** The dialog's state on the screen: `key` is new on every opening (a blank form). */
export interface NewProfileState {
  opened: boolean;
  key: number;
}

interface Props extends Omit<FormProps, 'onCancel'> {
  ref?: Ref<HTMLDivElement>;
  state: NewProfileState | null;
  fullScreen: boolean;
  /** `Esc`, "Fechar" and "Cancelar"; the caller ignores them while the profile is on its way. */
  onClose: () => void;
  /** The dialog finished closing: the caller gives the focus back. */
  onClosed: () => void;
}

/**
 * "Novo perfil" (§ 6.5, #144): any examiner, the admin master too, creates a requirement profile
 * as a whole copy of a ready profile. `Esc`, "Fechar" and "Cancelar" close it, except while the
 * request is on its way.
 */
export function NewProfileDialog({
  ref,
  state,
  fullScreen,
  profiles,
  error,
  saving,
  onSubmit,
  onClose,
  onClosed,
}: Props) {
  return (
    <Modal
      ref={ref}
      opened={state?.opened ?? false}
      onClose={onClose}
      title={TITLE}
      centered
      fullScreen={fullScreen}
      closeOnEscape={!saving}
      closeOnClickOutside={!saving}
      // The profile shown changes once it is created: `onClosed` gives the focus back.
      returnFocus={false}
      onExitTransitionEnd={onClosed}
      closeButtonProps={{ 'aria-label': 'Fechar', disabled: saving }}
    >
      {state && (
        <NewProfileForm
          key={state.key}
          profiles={profiles}
          error={error}
          saving={saving}
          onSubmit={onSubmit}
          onCancel={onClose}
        />
      )}
    </Modal>
  );
}
