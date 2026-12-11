import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useEffect, useRef, type Ref } from 'react';

import { ApiError, errorMessage } from '../../api/client';
import type { RequirementProfile } from '../../api/types';
import { focusIfLost } from '../exam/focus';
import { isFinalDeleteRefusal } from './profileFormModel';
import {
  DELETE_PROFILE_FAILURE_TITLE,
  DELETE_PROFILE_TITLE,
  deleteProfileQuestion,
} from './profileText';

function errorTitle(error: unknown): string {
  return error instanceof ApiError && error.status === 403
    ? 'Sem permissão'
    : DELETE_PROFILE_FAILURE_TITLE;
}

interface ContentProps {
  /** The profile to delete, as it was when the dialog opened. */
  profile: RequirementProfile;
  deleting: boolean;
  /** Error of the last API attempt, or null. */
  error: unknown;
  onConfirm: () => void;
  /** "Cancelar", and "Fechar" after a final refusal. */
  onCancel: () => void;
}

/**
 * The question and the buttons: "Cancelar" (the focus at the opening) and "Excluir perfil" (the
 * filled red of a danger that cannot be undone, skill `tomiyama-design`). A refusal that no new
 * try would change (`isFinalDeleteRefusal`: an event uses the profile, a copy, the profile gone,
 * the main one) leaves the API's message and only "Fechar"; any other (another change on its way,
 * the system busy, no connection) shows its message, and "Excluir perfil" may go again. The first
 * button is the same element in every state ("Cancelar", then "Fechar"): the focus the dialog
 * gives it at the opening stays on it.
 */
function DeleteProfileContent({ profile, deleting, error, onConfirm, onCancel }: ContentProps) {
  const hasError = error !== null && error !== undefined;
  const final = isFinalDeleteRefusal(error);
  const firstButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);

  // A refusal: "Excluir perfil" was disabled while it went (a browser takes the focus away from
  // it), or the refusal took it away. A lost focus goes to "Fechar" when it is all that is left,
  // or else back to "Excluir perfil", for a new try (§ 6.7). A focus the user has elsewhere stays.
  useEffect(() => {
    if (error === null || error === undefined || deleting) return;
    focusIfLost(final ? firstButton.current : [confirmButton.current, firstButton.current]);
  }, [error, final, deleting]);

  return (
    <Stack gap="md">
      {!final && <Text style={{ overflowWrap: 'anywhere' }}>{deleteProfileQuestion(profile)}</Text>}
      {hasError && (
        <Alert
          color="red"
          variant="light"
          role="alert"
          icon={<IconAlertCircle aria-hidden />}
          title={errorTitle(error)}
          style={{ overflowWrap: 'anywhere' }}
        >
          {errorMessage(error)}
        </Alert>
      )}
      <Group justify="flex-end" gap="sm">
        <Button
          ref={firstButton}
          variant="default"
          onClick={onCancel}
          disabled={deleting}
          data-autofocus
        >
          {final ? 'Fechar' : 'Cancelar'}
        </Button>
        {!final && (
          // red.9: white text at 4.5:1 or more, also on hover (§ 6.7).
          <Button ref={confirmButton} color="red.9" loading={deleting} onClick={onConfirm}>
            {DELETE_PROFILE_TITLE}
          </Button>
        )}
      </Group>
    </Stack>
  );
}

/**
 * The dialog's state on the screen: the profile it deletes, as it was at the opening, and a `key`
 * new on every opening.
 */
export interface DeleteProfileState {
  profile: RequirementProfile;
  opened: boolean;
  key: number;
}

interface Props {
  ref?: Ref<HTMLDivElement>;
  state: DeleteProfileState | null;
  fullScreen: boolean;
  /** The `DELETE` is on its way. */
  deleting: boolean;
  error: unknown;
  onConfirm: () => void;
  /** `Esc`, "Fechar" and "Cancelar"; the caller ignores them while the `DELETE` is on its way. */
  onClose: () => void;
  /** The dialog finished closing: the caller gives the focus back. */
  onClosed: () => void;
}

/**
 * "Excluir perfil" (§ 6.5, § 3.2.1, RN017, #144, step 4c-2): any examiner, the admin master too,
 * deletes a profile that is not the main one and that no event uses; its items are deleted in
 * the background. `Esc`, "Fechar" and "Cancelar" close it, except while the request is on its
 * way.
 */
export function DeleteProfileDialog({
  ref,
  state,
  fullScreen,
  deleting,
  error,
  onConfirm,
  onClose,
  onClosed,
}: Props) {
  return (
    <Modal
      ref={ref}
      opened={state?.opened ?? false}
      onClose={onClose}
      title={DELETE_PROFILE_TITLE}
      centered
      fullScreen={fullScreen}
      closeOnEscape={!deleting}
      closeOnClickOutside={!deleting}
      // "Excluir" is gone once the deletion starts (or the profile is gone): `onClosed` gives the
      // focus back.
      returnFocus={false}
      onExitTransitionEnd={onClosed}
      closeButtonProps={{ 'aria-label': 'Fechar', disabled: deleting }}
    >
      {state && (
        <DeleteProfileContent
          key={state.key}
          profile={state.profile}
          deleting={deleting}
          error={error}
          onConfirm={onConfirm}
          onCancel={onClose}
        />
      )}
    </Modal>
  );
}
