import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { IconAlertCircle, IconUserMinus } from '@tabler/icons-react';
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';

import { ApiError, errorMessage } from '../../api/client';
import {
  isExamNotFound,
  isRemovalOutdated,
  useExamMarkCount,
  useRemoveAttendance,
} from '../../api/queries';
import { useSendLock } from '../../lib/sendLock';
import { focusIsLost } from '../exam/focus';
import { verdictButtonProps } from '../exam/verdictButton';
import { LoadingState } from '../students/screenStates';
import { removeAttendanceQuestion } from './examDayModel';

/** The attendance to remove (RN020): a student of the list, in the event of the list. */
export interface RemovalTarget {
  eventId: string;
  studentId: string;
  studentName: string;
  /** Ids the screen knows of the student's exam in the event (`knownExamIds`). */
  examIds: readonly string[];
}

interface Props {
  ref?: Ref<HTMLDivElement>;
  /** Read when the dialog opens: texts and request stay those of the opening. */
  target: RemovalTarget | null;
  opened: boolean;
  fullScreen: boolean;
  /** "Cancelar", "Fechar", the X or `Esc`; never called while the removal is on its way. */
  onClose: () => void;
  /** The API removed the attendance (204): the caller closes the dialog and says so. */
  onRemoved: (target: RemovalTarget) => void;
  /**
   * These exams no longer exist (the 204, or the 404 "Exame não encontrado"): the screen keeps
   * them out of the list, also when a reload still brings them (eventually consistent).
   */
  onExamsGone: (examIds: readonly string[]) => void;
  /** The dialog finished closing: the caller gives the focus back. */
  onClosed: () => void;
}

interface ContentProps {
  target: RemovalTarget;
  /** The dialog is open, not fading out after the removal. */
  active: boolean;
  sending: boolean;
  /** The last refusal of the `DELETE`, or `null`. */
  error: unknown;
  onCancel: () => void;
  /** `readExamId`: the exam the sheet brought at the opening; `null` when that read failed. */
  onConfirm: (readExamId: string | null) => void;
}

/**
 * The question and the buttons. Waits for the sheet with no way to confirm meanwhile; the count
 * of marks is that of the opening. A refusal that says the situation changed (decided, closed,
 * removed elsewhere) shows the API's message and only "Fechar"; the others leave "Remover
 * presença" for a new try. The first button is the same element in every state ("Cancelar", then
 * "Fechar"): it has the focus at the opening (a destructive action), and takes the one the
 * removed "Remover presença" had.
 */
function RemoveAttendanceContent({
  target,
  active,
  sending,
  error,
  onCancel,
  onConfirm,
}: ContentProps) {
  const marks = useExamMarkCount(target.eventId, target.studentId);
  const loading = marks.state === 'loading';
  const outdated = isRemovalOutdated(error);
  const hasError = error !== null && error !== undefined;
  const firstButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);

  // A focus lost in the dialog comes back to one of its buttons (§ 6.7): a real browser takes it
  // from "Remover presença" while it is busy (disabled), and an outdated refusal removes that
  // button. Then "Fechar", or "Remover presença" for a new try. Not while it fades out.
  useEffect(() => {
    if (!active || sending || !focusIsLost()) return;
    (outdated ? firstButton.current : (confirmButton.current ?? firstButton.current))?.focus();
  }, [active, sending, outdated, error]);

  let body: ReactNode;
  if (loading) {
    body = <LoadingState label="Carregando as marcações do exame…" />;
  } else if (outdated) {
    // The error below says it, with the API's message; there is no question to answer.
    body = null;
  } else {
    const count = marks.state === 'ready' ? marks.count : null;
    body = (
      <Text style={{ overflowWrap: 'anywhere' }}>
        {removeAttendanceQuestion(target.studentName, count)}
      </Text>
    );
  }

  return (
    <Stack gap="md">
      {body}
      {hasError && (
        <Alert
          color="red"
          variant="light"
          role="alert"
          icon={<IconAlertCircle aria-hidden />}
          title={
            error instanceof ApiError && error.status === 403
              ? 'Sem permissão'
              : 'Não foi possível remover a presença'
          }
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
          disabled={sending}
          data-autofocus
        >
          {outdated ? 'Fechar' : 'Cancelar'}
        </Button>
        {!loading && !outdated && (
          // Danger (skill `tomiyama-design`): the red of the logo, filled, white text at 5.13:1
          // (7.46:1 on hover), with the light border of the dark scheme (`verdictButtonProps`).
          <Button
            ref={confirmButton}
            {...verdictButtonProps('negative')}
            leftSection={<IconUserMinus size={18} aria-hidden />}
            loading={sending}
            onClick={() => {
              onConfirm(marks.state === 'ready' ? marks.examId : null);
            }}
          >
            Remover presença
          </Button>
        )}
      </Group>
    </Stack>
  );
}

/**
 * Confirmation of "Remover presença" (§ 6.3, RN020, #199): `DELETE /events/{id}/exams/{student_id}`
 * undoes an attendance confirmed by mistake, without approving or failing the student. The
 * question counts the marks that go with the exam, read from the sheet once per opening
 * (`useExamMarkCount`). The API decides; its message stays in the dialog. One request at a time
 * (`useSendLock`, also while the dialog fades out after the removal, #88); `Esc`, the X and
 * "Cancelar" wait for the answer.
 */
export function RemoveAttendanceDialog({
  ref,
  target,
  opened,
  fullScreen,
  onClose,
  onRemoved,
  onExamsGone,
  onClosed,
}: Props) {
  const remove = useRemoveAttendance();
  const lock = useSendLock();
  const sending = remove.isPending;

  const [shown, setShown] = useState<RemovalTarget | null>(opened ? target : null);
  const [error, setError] = useState<unknown>(null);
  const [wasOpened, setWasOpened] = useState(opened);
  // Counts the openings: each one reads the sheet again (the content remounts).
  const [opening, setOpening] = useState(0);
  // A new opening starts from the target as it is now, without the error of the previous one.
  if (opened !== wasOpened) {
    setWasOpened(opened);
    if (opened) {
      setShown(target);
      setError(null);
      setOpening((count) => count + 1);
    }
  }

  // Opening again cancels the closing, and with it `onExitTransitionEnd`: free the lock here.
  useEffect(() => {
    if (opened) lock.release();
  }, [opened, lock]);

  const requestClose = () => {
    if (lock.held() || sending) return;
    onClose();
  };

  const confirm = (readExamId: string | null) => {
    if (!shown || sending || !lock.take()) return;
    setError(null);
    const removal = shown;
    const examIds =
      readExamId === null || removal.examIds.includes(readExamId)
        ? removal.examIds
        : [...removal.examIds, readExamId];
    remove.mutate(
      { eventId: removal.eventId, studentId: removal.studentId },
      {
        onSuccess: () => {
          // No new DELETE while the dialog fades out: until `onExitTransitionEnd`.
          lock.keepUntilClosed();
          onExamsGone(examIds);
          onRemoved(removal);
        },
        onError: (failure) => {
          // The dialog stays open with the API message.
          lock.release();
          if (isExamNotFound(failure)) onExamsGone(examIds);
          setError(failure);
        },
      },
    );
  };

  const closed = () => {
    lock.closed();
    onClosed();
  };

  return (
    <Modal
      ref={ref}
      opened={opened}
      onClose={requestClose}
      title="Remover presença"
      centered
      fullScreen={fullScreen}
      closeOnEscape={!sending}
      closeOnClickOutside={!sending}
      returnFocus={false}
      onExitTransitionEnd={closed}
      closeButtonProps={{ 'aria-label': 'Fechar', disabled: sending }}
    >
      {shown && (
        <RemoveAttendanceContent
          key={`${shown.eventId}:${shown.studentId}:${String(opening)}`}
          target={shown}
          active={opened}
          sending={sending}
          error={error}
          onCancel={requestClose}
          onConfirm={confirm}
        />
      )}
    </Modal>
  );
}
