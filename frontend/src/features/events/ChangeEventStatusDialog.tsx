import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { IconAlertCircle, IconAlertTriangle } from '@tabler/icons-react';
import { useEffect, useState, type ReactNode, type Ref } from 'react';

import { ApiError, errorMessage } from '../../api/client';
import { useEventInProgressCount, useUpdateEvent, type InProgressCount } from '../../api/queries';
import type { ExamEvent } from '../../api/types';
import { useSendLock } from '../../lib/sendLock';
import { LoadingState } from '../students/screenStates';
import {
  closingRefusal,
  nextStatus,
  statusChangeQuestion,
  statusChangeTexts,
  type StatusChangeTexts,
} from './eventStatusChange';

interface Props {
  ref?: Ref<HTMLDivElement>;
  /**
   * The event as the screen shows it. Read when the dialog opens: the texts and the request
   * stay those of the opening, also while the dialog fades out after the change.
   */
  event: ExamEvent | null;
  opened: boolean;
  fullScreen: boolean;
  /** "Cancelar", "Fechar" or `Esc`; never called while the change is on its way. */
  onClose: () => void;
  /** The API saved the change: the caller closes the dialog (`opened` false), and may say so. */
  onChanged: (saved: ExamEvent) => void;
  /** The dialog finished closing: the caller gives the focus back. */
  onClosed: () => void;
}

interface ContentProps {
  event: ExamEvent;
  /** The exams in progress of the event to close; `null` when reopening (nothing to read). */
  check: InProgressCount | null;
  texts: StatusChangeTexts;
  sending: boolean;
  /** The last refusal of the `PUT`, or `null`. */
  error: unknown;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * The question and the buttons. Closing waits for the count of exams in progress, with no way
 * to confirm meanwhile; with any, only the API's refusal and "Fechar" (#198). The first button
 * is the same element in every state ("Cancelar", then "Fechar"): the focus the dialog gives
 * it at the opening stays on it when the count arrives.
 */
function StatusChangeContent({
  event,
  check,
  texts,
  sending,
  error,
  onCancel,
  onConfirm,
}: ContentProps) {
  const loading = check?.state === 'loading';
  const inProgress = check?.state === 'ready' ? check.count : 0;
  const refused = inProgress > 0;
  const hasError = error !== null && error !== undefined;

  let body: ReactNode;
  if (loading) {
    body = <LoadingState label="Carregando exames do evento…" />;
  } else if (refused) {
    body = (
      <Alert
        color="orange"
        variant="light"
        role="alert"
        icon={<IconAlertTriangle aria-hidden />}
        style={{ overflowWrap: 'anywhere' }}
      >
        {closingRefusal(inProgress)}
      </Alert>
    );
  } else {
    body = <Text style={{ overflowWrap: 'anywhere' }}>{statusChangeQuestion(event)}</Text>;
  }

  return (
    <Stack gap="md">
      {body}
      {hasError && !refused && (
        <Alert
          color="red"
          variant="light"
          role="alert"
          icon={<IconAlertCircle aria-hidden />}
          title={
            error instanceof ApiError && error.status === 403 ? 'Sem permissão' : texts.failure
          }
        >
          {errorMessage(error)}
        </Alert>
      )}
      <Group justify="flex-end" gap="sm">
        <Button variant="default" onClick={onCancel} disabled={sending} data-autofocus>
          {refused ? 'Fechar' : 'Cancelar'}
        </Button>
        {!loading && !refused && (
          <Button loading={sending} onClick={onConfirm}>
            {texts.action}
          </Button>
        )}
      </Group>
    </Stack>
  );
}

/** Closing: counts the exams in progress, once per opening (mounted with it). */
function ClosingContent(props: Omit<ContentProps, 'check'>) {
  const check = useEventInProgressCount(props.event.id);
  return <StatusChangeContent {...props} check={check} />;
}

/**
 * Confirmation of "Encerrar" / "Reabrir" (§ 6.5, RN016): `PUT /events/{id}` with the name of
 * the event and the other status, the same body as the edit form (the date never changes and
 * is not sent). Closing blocks attendance and marking. An open event with exams in progress is
 * not closed (RN008a, #198): before offering "Encerrar", the dialog counts them
 * (`GET /events/{id}/exams`) and, with any, says so and offers only "Fechar". A failed read
 * leaves the confirmation as before. The API decides; its message stays in the dialog (403,
 * 404 of an event deleted meanwhile, 409 of exams in progress, 503) and a new try may go.
 *
 * Self-contained, for any screen with an event (events list, exam day): it sends the request
 * itself, with one request at a time (`useSendLock`, also while it fades out after a change
 * that worked, #88). `useUpdateEvent` updates the events list and what is cached under the
 * event.
 */
export function ChangeEventStatusDialog({
  ref,
  event,
  opened,
  fullScreen,
  onClose,
  onChanged,
  onClosed,
}: Props) {
  const update = useUpdateEvent();
  const lock = useSendLock();
  const sending = update.isPending;

  const [shown, setShown] = useState<ExamEvent | null>(opened ? event : null);
  const [error, setError] = useState<unknown>(null);
  const [wasOpened, setWasOpened] = useState(opened);
  // Counts the openings: each one counts the exams in progress again (the content remounts).
  const [opening, setOpening] = useState(0);
  // A new opening starts from the event as it is now, without the error of the previous one.
  if (opened !== wasOpened) {
    setWasOpened(opened);
    if (opened) {
      setShown(event);
      setError(null);
      setOpening((count) => count + 1);
    }
  } else if (opened && event !== null && event.id !== shown?.id) {
    setShown(event);
    setError(null);
  }

  // Opening again cancels the closing, and with it `onExitTransitionEnd`: free the lock here.
  useEffect(() => {
    if (opened) lock.release();
  }, [opened, lock]);

  const requestClose = () => {
    if (lock.held() || sending) return;
    onClose();
  };

  const confirm = () => {
    if (!shown || sending || !lock.take()) return;
    setError(null);
    update.mutate(
      { id: shown.id, input: { name: shown.name, status: nextStatus(shown.status) } },
      {
        onSuccess: (saved) => {
          // No new PUT while the dialog fades out: until `onExitTransitionEnd`.
          lock.keepUntilClosed();
          onChanged(saved);
        },
        onError: (failure) => {
          // The dialog stays open with the API message: a new try may go.
          lock.release();
          setError(failure);
        },
      },
    );
  };

  const closed = () => {
    lock.closed();
    onClosed();
  };

  const texts = statusChangeTexts(shown ? nextStatus(shown.status) : 'CLOSED');
  const contentProps = {
    texts,
    sending,
    error,
    onCancel: requestClose,
    onConfirm: confirm,
  };

  return (
    <Modal
      ref={ref}
      opened={opened}
      onClose={requestClose}
      title={texts.title}
      centered
      fullScreen={fullScreen}
      closeOnEscape={!sending}
      closeOnClickOutside={!sending}
      returnFocus={false}
      onExitTransitionEnd={closed}
      closeButtonProps={{ 'aria-label': 'Fechar', disabled: sending }}
    >
      {shown &&
        (nextStatus(shown.status) === 'CLOSED' ? (
          <ClosingContent key={`${shown.id}:${String(opening)}`} event={shown} {...contentProps} />
        ) : (
          <StatusChangeContent event={shown} check={null} {...contentProps} />
        ))}
    </Modal>
  );
}
