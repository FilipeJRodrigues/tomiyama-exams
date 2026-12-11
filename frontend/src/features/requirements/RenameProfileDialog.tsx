import { Alert, Button, Group, Modal, Stack, TextInput } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useEffect, useId, useRef, useState, type Ref, type SubmitEvent } from 'react';

import { ApiError, errorMessage } from '../../api/client';
import type { RequirementProfile, RequirementProfileRenameInput } from '../../api/types';
import { focusIfLost } from '../exam/focus';
import { isFinalRenameRefusal, isNameRefusal, planRename } from './profileFormModel';
import { PROFILE_NAME_HINT, RENAME_FAILURE_TITLE, RENAME_PROFILE_TITLE } from './profileText';

function apiErrorTitle(error: unknown): string {
  return error instanceof ApiError && error.status === 403 ? 'Sem permissão' : RENAME_FAILURE_TITLE;
}

interface FormProps {
  /** The profile to rename, as it was when the dialog opened: its name fills the field. */
  profile: RequirementProfile;
  /** The profiles as the screen has them now (the names already used). */
  profiles: readonly RequirementProfile[];
  /** Error of the last API attempt, or null. */
  error: unknown;
  saving: boolean;
  onSubmit: (input: RequirementProfileRenameInput) => void;
  /** "Cancelar", "Fechar", and "Salvar" with the name as it is (nothing to send). */
  onCancel: () => void;
}

/**
 * The name of "Renomear perfil", filled with the profile's. A refusal about the name (a field
 * error of the API, a name another profile has) shows its message in the field; one that a new
 * try would not change (the profile gone, being deleted, the main one) leaves the message and
 * only "Fechar"; any other (another change on its way, the system busy, no connection) shows its
 * message above the field, and "Salvar" may go again.
 */
function RenameProfileForm({ profile, profiles, error, saving, onSubmit, onCancel }: FormProps) {
  const errorId = useId();
  const nameId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState(profile.name);
  /** The error of the client checks, until the field is edited or sent again. */
  const [checkError, setCheckError] = useState<string | undefined>(undefined);
  /** The API's refusal of the name that the field was edited after: its message is gone. */
  const [editedAfter, setEditedAfter] = useState<unknown>(null);
  const hasApiError = error !== null && error !== undefined;
  const final = isFinalRenameRefusal(error);
  const aboutName = isNameRefusal(error);
  const fieldError =
    checkError ?? (aboutName && error !== editedAfter ? errorMessage(error) : undefined);
  const alertError = hasApiError && !aboutName;

  // A refusal of the API: "Salvar" was disabled while it went (a browser takes the focus away
  // from it), so a lost focus goes to "Fechar" when it is all that is left, or else to the name
  // (§ 6.7). A focus the user has elsewhere stays.
  useEffect(() => {
    if (error === null || error === undefined) return;
    focusIfLost(final ? closeRef.current : document.getElementById(nameId));
  }, [error, final, nameId]);

  if (final) {
    return (
      <Stack gap="md">
        <Alert
          color="red"
          variant="light"
          role="alert"
          icon={<IconAlertCircle aria-hidden />}
          title={apiErrorTitle(error)}
          style={{ overflowWrap: 'anywhere' }}
        >
          {errorMessage(error)}
        </Alert>
        <Group justify="flex-end" gap="sm">
          <Button ref={closeRef} variant="default" onClick={onCancel}>
            Fechar
          </Button>
        </Group>
      </Stack>
    );
  }

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const plan = planRename(name, profile, profiles);
    if (plan.kind === 'invalid') {
      setCheckError(plan.error);
      document.getElementById(nameId)?.focus();
      return;
    }
    setCheckError(undefined);
    if (plan.kind === 'unchanged') onCancel();
    else onSubmit(plan.input);
  };

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-label={RENAME_PROFILE_TITLE}
      aria-describedby={alertError ? errorId : undefined}
    >
      <Stack gap="md">
        {alertError && (
          <Alert
            id={errorId}
            color="red"
            variant="light"
            role="alert"
            icon={<IconAlertCircle aria-hidden />}
            title={apiErrorTitle(error)}
            style={{ overflowWrap: 'anywhere' }}
          >
            {errorMessage(error)}
          </Alert>
        )}
        <TextInput
          id={nameId}
          label="Nome"
          description={PROFILE_NAME_HINT}
          required
          autoComplete="off"
          value={name}
          error={fieldError}
          onChange={(event) => {
            const { value } = event.currentTarget;
            setName(value);
            // The message goes away as soon as the field is edited; sending checks again.
            setCheckError(undefined);
            if (aboutName) setEditedAfter(error);
          }}
          data-autofocus
        />
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={onCancel} disabled={saving}>
            Cancelar
          </Button>
          <Button type="submit" loading={saving}>
            Salvar
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/**
 * The dialog's state on the screen: the profile it renames, as it was at the opening, and a `key`
 * new on every opening (the field starts again from the profile's name).
 */
export interface RenameProfileState {
  profile: RequirementProfile;
  opened: boolean;
  key: number;
}

interface Props extends Omit<FormProps, 'onCancel' | 'profile'> {
  ref?: Ref<HTMLDivElement>;
  state: RenameProfileState | null;
  fullScreen: boolean;
  /** `Esc`, "Fechar" and "Cancelar"; the caller ignores them while the name is on its way. */
  onClose: () => void;
  /** The dialog finished closing: the caller gives the focus back. */
  onClosed: () => void;
}

/**
 * "Renomear perfil" (§ 6.5, § 3.2.1, #144): any examiner, the admin master too, renames a profile
 * that is not the main one, also while it copies. `Esc`, "Fechar" and "Cancelar" close it, except
 * while the request is on its way.
 */
export function RenameProfileDialog({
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
      title={RENAME_PROFILE_TITLE}
      centered
      fullScreen={fullScreen}
      closeOnEscape={!saving}
      closeOnClickOutside={!saving}
      // "Renomear" may be gone once it closes (the profile gone or being deleted): `onClosed`
      // gives the focus back.
      returnFocus={false}
      onExitTransitionEnd={onClosed}
      closeButtonProps={{ 'aria-label': 'Fechar', disabled: saving }}
    >
      {state && (
        <RenameProfileForm
          key={state.key}
          profile={state.profile}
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
