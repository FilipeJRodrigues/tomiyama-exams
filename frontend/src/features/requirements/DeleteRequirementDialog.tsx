import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useEffect, useRef, type Ref } from 'react';

import { ApiError, errorMessage } from '../../api/client';
import type { Requirement } from '../../api/types';
import { focusIfLost } from '../exam/focus';
import { kindLabel, shortText } from './requirementText';

function errorTitle(error: unknown): string {
  return error instanceof ApiError && error.status === 403
    ? 'Sem permissão'
    : 'Não foi possível excluir';
}

interface Props {
  ref?: Ref<HTMLDivElement>;
  requirement: Requirement | null;
  beltName: string | undefined;
  opened: boolean;
  deleting: boolean;
  error: unknown;
  fullScreen: boolean;
  onConfirm: () => void;
  onClose: () => void;
  onClosed: () => void;
}

/**
 * Confirmation of `DELETE /requirements/{id}` (§ 6.5). `Esc`, "Fechar" and "Cancelar" close
 * it, except while the request is on its way. An item with answers is refused by the API
 * with 409; the message stays in the dialog, and so does "Excluir" (every refusal leaves it for
 * a new try).
 */
export function DeleteRequirementDialog({
  ref,
  requirement,
  beltName,
  opened,
  deleting,
  error,
  fullScreen,
  onConfirm,
  onClose,
  onClosed,
}: Props) {
  const hasError = error !== null && error !== undefined;
  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);

  // A refusal: "Excluir" was disabled while it went (a browser takes the focus away from it, and
  // the dialog's focus trap does not bring it back), so a lost focus goes back to "Excluir", for
  // a new try (§ 6.7). A focus the user has elsewhere stays.
  useEffect(() => {
    if (!opened || error === null || error === undefined || deleting) return;
    focusIfLost([confirmButton.current, cancelButton.current]);
  }, [opened, error, deleting]);

  return (
    <Modal
      ref={ref}
      opened={opened}
      onClose={onClose}
      title="Excluir requisito"
      centered
      fullScreen={fullScreen}
      closeOnEscape={!deleting}
      closeOnClickOutside={!deleting}
      returnFocus={false}
      onExitTransitionEnd={onClosed}
      closeButtonProps={{ 'aria-label': 'Fechar', disabled: deleting }}
    >
      {requirement && (
        <Stack gap="md">
          <Text style={{ overflowWrap: 'anywhere' }}>
            Excluir o item “{shortText(requirement.description)}” ({kindLabel(requirement.kind)}
            {beltName ? `, faixa ${beltName}` : ''})? Esta ação não pode ser desfeita.
          </Text>
          {hasError && (
            <Alert
              color="red"
              variant="light"
              role="alert"
              icon={<IconAlertCircle aria-hidden />}
              title={errorTitle(error)}
            >
              {errorMessage(error)}
            </Alert>
          )}
          <Group justify="flex-end" gap="sm">
            <Button
              ref={cancelButton}
              variant="default"
              onClick={onClose}
              disabled={deleting}
              data-autofocus
            >
              Cancelar
            </Button>
            {/* red.9: white text at 4.5:1 or more, also on hover (§ 6.7). */}
            <Button ref={confirmButton} color="red.9" loading={deleting} onClick={onConfirm}>
              Excluir
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}
