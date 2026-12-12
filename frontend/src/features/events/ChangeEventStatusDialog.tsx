import { Alert, Button, Group, List, Modal, Stack, Text, type ButtonProps } from '@mantine/core';
import { IconAlertCircle, IconAlertTriangle } from '@tabler/icons-react';
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';

import { ApiError, errorMessage } from '../../api/client';
import {
  isClosingRemovalOutdated,
  isEventNotFound,
  useCloseEventRemoving,
  useEventInProgressCount,
  usePendingAttendances,
  useUpdateEvent,
  type InProgressCount,
} from '../../api/queries';
import type { ExamEvent, ExamWithMarkCount } from '../../api/types';
import { useActivationDelay } from '../../lib/activationDelay';
import { useSendLock } from '../../lib/sendLock';
import { DELETED_STUDENT } from '../exam/examModel';
import { focusIsLost } from '../exam/focus';
import { verdictButtonProps } from '../exam/verdictButton';
import { LoadError, LoadingState } from '../students/screenStates';
import { useRetryFocus } from '../students/useRetryFocus';
import {
  CLOSE_ANYWAY,
  CLOSE_REMOVING_TEXT,
  CLOSE_REMOVING_TITLE,
  MAX_REMOVALS_ON_CLOSE,
  NO_PENDING_ATTENDANCE,
  PENDING_LOAD_FAILURE,
  SECOND_STEP_ACTIVATION_DELAY_MS,
  TOO_MANY_REMOVALS,
  closeRemovingLabel,
  closingRefusal,
  isClosingRefusal,
  markCountLabel,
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
  /**
   * The API saved the change: the caller closes the dialog (`opened` false), and may say so.
   * `removedCount`: the attendances the closing removed (#211); 0 for the `PUT`.
   */
  onChanged: (saved: ExamEvent, removedCount: number) => void;
  /**
   * The closing removed the attendances of these exams (#211): the screen keeps them out of its
   * lists, also when a reload still brings them (eventually consistent).
   */
  onExamsGone?: (examIds: readonly string[]) => void;
  /** The dialog finished closing: the caller gives the focus back. */
  onClosed: () => void;
}

/** The step of a closing: the confirmation, then the list of the attendances to remove (#211). */
type ClosingStep = 'confirm' | 'removals';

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
  /** "Encerrar mesmo assim" (#211): to the second step. Only when closing. */
  onCloseAnyway?: () => void;
}

/**
 * The question and the buttons. Closing waits for the count of exams in progress, with no way
 * to confirm meanwhile. With any (#198), the API's refusal of the `PUT` and, since #211,
 * "Encerrar mesmo assim", which only leads to the second step (`RemovalsContent`); no `PUT`
 * goes. The count is that of the opening; if exams went into progress after it, the `PUT` gets
 * the API's 409, which shows its message and leaves only "Fechar". The first button is the same
 * element in every state ("Cancelar", then "Fechar"): the focus the dialog gives it at the
 * opening stays on it when the count arrives, and it takes the focus of "Encerrar" when the 409
 * removes it.
 */
function StatusChangeContent({
  event,
  check,
  texts,
  sending,
  error,
  onCancel,
  onConfirm,
  onCloseAnyway,
}: ContentProps) {
  const loading = check?.state === 'loading';
  const inProgress = check?.state === 'ready' ? check.count : 0;
  // Exams in progress at the opening: the `PUT` would be refused, so it is not offered.
  const pending = inProgress > 0;
  const refusedByApi = isClosingRefusal(error);
  const hasError = error !== null && error !== undefined;
  const firstButton = useRef<HTMLButtonElement>(null);

  // "Encerrar" had the focus and the 409 took it away: the focus goes to "Fechar" (§ 6.7).
  useEffect(() => {
    if (!refusedByApi || sending) return;
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected) {
      firstButton.current?.focus();
    }
  }, [refusedByApi, sending]);

  let body: ReactNode;
  if (loading) {
    body = <LoadingState label="Carregando exames do evento…" />;
  } else if (refusedByApi) {
    // The error below says it, with the API's message; there is no question to answer.
    body = null;
  } else if (pending) {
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

  let action: ReactNode = null;
  if (pending) {
    // Only opens the second step: a secondary danger button (skill `tomiyama-design`), the
    // `light` red of "Remover presença" on the exam day.
    action = onCloseAnyway && (
      <Button variant="light" color="red" onClick={onCloseAnyway}>
        {CLOSE_ANYWAY}
      </Button>
    );
  } else if (!loading && !refusedByApi) {
    action = (
      <Button loading={sending} onClick={onConfirm}>
        {texts.action}
      </Button>
    );
  }

  return (
    <Stack gap="md">
      {body}
      {hasError && !pending && (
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
        <Button
          ref={firstButton}
          variant="default"
          onClick={onCancel}
          disabled={sending}
          data-autofocus
        >
          {refusedByApi ? 'Fechar' : 'Cancelar'}
        </Button>
        {action}
      </Group>
    </Stack>
  );
}

/**
 * Closing: counts the exams in progress once per opening (mounted with it). The count stays
 * that of the opening while the dialog is open (see `useEventInProgressCount`).
 */
function ClosingContent(props: Omit<ContentProps, 'check'>) {
  const check = useEventInProgressCount(props.event.id);
  return <StatusChangeContent {...props} check={check} />;
}

interface RemovalsProps {
  event: ExamEvent;
  /** The dialog is open, not fading out after the closing. */
  active: boolean;
  texts: StatusChangeTexts;
  sending: boolean;
  /** The last refusal of the `POST`, or `null`. */
  error: unknown;
  onCancel: () => void;
  /** Sends the closing with exactly these exams (the list on the screen). */
  onConfirm: (exams: readonly ExamWithMarkCount[]) => void;
}

type StepButtonProps = ButtonProps & {
  ref?: Ref<HTMLButtonElement>;
  onClick: () => void;
};

/**
 * A button of the second step (#211): it ignores the activation (click, tap, Enter, Space: all
 * reach `onClick`) for `SECOND_STEP_ACTIVATION_DELAY_MS` after it appears (`useActivationDelay`),
 * with nothing changing on the screen. A double click or a repeated Enter on "Encerrar mesmo
 * assim" would otherwise land on the button that appears in its place: "Cancelar" (which has the
 * focus when the step starts) or, once the list is there, "Encerrar e remover N presenças",
 * which would remove the attendances before the examiner saw the list. Each button counts from
 * its own appearance: the one that sends appears with the list, later than "Cancelar".
 */
function StepButton({ onClick, ...props }: StepButtonProps) {
  const settled = useActivationDelay(SECOND_STEP_ACTIVATION_DELAY_MS);
  return (
    <Button
      {...props}
      onClick={() => {
        if (settled()) onClick();
      }}
    />
  );
}

/** One student of the list: the name and the marks, read together (one `li`). */
function PendingItem({ exam }: { exam: ExamWithMarkCount }) {
  const marks = markCountLabel(exam.marked_count);
  return (
    <List.Item>
      <Text span inherit fw={600}>
        {exam.student_name ?? DELETED_STUDENT}
      </Text>
      {marks !== null && ` · ${marks}`}
    </List.Item>
  );
}

/**
 * The second step of the closing with exams in progress (§ 6.5, RN016, RN020, #211): the list of
 * the students whose exam is in progress, read when the step starts (`usePendingAttendances`,
 * with the marks of each one), and "Encerrar e remover N presenças", which sends exactly that
 * list (`POST /events/{id}/close`). While it reads, only "Cancelar"; a failed read shows the
 * error with "Tentar de novo", except the 404 of an event deleted after the first step, which
 * shows the API's message and only "Fechar" (the events list reloads, `usePendingAttendances`).
 * More than `MAX_REMOVALS_ON_CLOSE`: the API's limit, written, and the button disabled. A list
 * that came empty (decided or removed meanwhile): "Encerrar evento", with the empty list. A
 * refusal that says the situation changed (`isClosingRemovalOutdated`) shows the API's message
 * and only "Fechar"; the others leave the button for a new try.
 *
 * Its buttons ignore the activation for a moment after they appear (`StepButton`), so the second
 * click of a double click on "Encerrar mesmo assim" does nothing here.
 *
 * Focus (§ 6.7): on "Cancelar" when the step starts (a destructive action). "Cancelar" is the
 * same element in every state, and turns into "Fechar" after a refusal: a focus lost in the
 * dialog (the button busy while it sends, or taken away by the refusal) comes back to it, or to
 * the button that sends, for a new try.
 */
function RemovalsContent({
  event,
  active,
  texts,
  sending,
  error,
  onCancel,
  onConfirm,
}: RemovalsProps) {
  const pending = usePendingAttendances(event.id);
  const firstButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const retryFocus = useRetryFocus([pending], firstButton);
  const outdated = isClosingRemovalOutdated(error);
  const hasError = error !== null && error !== undefined;
  const list = pending.list;
  // The event was deleted after the first step: reading again cannot work.
  const gone = list.state === 'failed' && isEventNotFound(list.error);
  // Nothing left to try in this dialog: only "Fechar".
  const terminal = outdated || gone;

  // The step starts: the focus goes to "Cancelar", away from the button that brought it here.
  useEffect(() => {
    firstButton.current?.focus();
  }, []);

  // A focus lost in the dialog comes back to one of its buttons (§ 6.7): a real browser takes it
  // from the busy button while it sends, and an outdated refusal removes that button. Then
  // "Fechar", or the button that sends, for a new try. Not while it fades out.
  useEffect(() => {
    if (!active || sending || !focusIsLost()) return;
    (terminal ? firstButton.current : (confirmButton.current ?? firstButton.current))?.focus();
  }, [active, sending, terminal, error]);

  let body: ReactNode = null;
  let action: ReactNode = null;
  if (outdated) {
    // The error below says it, with the API's message; the list is no longer the one to send.
  } else if (list.state === 'loading') {
    body = <LoadingState label="Carregando alunos com exame em andamento…" />;
  } else if (gone) {
    // The API's message, with no "Tentar de novo": the same read would get the same 404.
    body = (
      <Alert
        color="red"
        variant="light"
        role="alert"
        icon={<IconAlertCircle aria-hidden />}
        title={PENDING_LOAD_FAILURE}
        style={{ overflowWrap: 'anywhere' }}
      >
        {errorMessage(list.error)}
      </Alert>
    );
  } else if (list.state === 'failed') {
    body = (
      <LoadError
        title={PENDING_LOAD_FAILURE}
        error={list.error}
        retrying={pending.fetchStatus === 'fetching'}
        onRetry={pending.retry}
        retryFocus={retryFocus}
      />
    );
  } else if (list.exams.length === 0) {
    body = <Text style={{ overflowWrap: 'anywhere' }}>{NO_PENDING_ATTENDANCE}</Text>;
    action = (
      <StepButton
        ref={confirmButton}
        loading={sending}
        onClick={() => {
          onConfirm(list.exams);
        }}
      >
        Encerrar evento
      </StepButton>
    );
  } else {
    const count = list.exams.length;
    const tooMany = count > MAX_REMOVALS_ON_CLOSE;
    body = (
      <>
        <Text style={{ overflowWrap: 'anywhere' }}>{CLOSE_REMOVING_TEXT}</Text>
        <List
          aria-label="Alunos com exame em andamento"
          spacing={4}
          style={{ overflowWrap: 'anywhere' }}
        >
          {list.exams.map((exam) => (
            <PendingItem key={exam.id} exam={exam} />
          ))}
        </List>
        {tooMany && (
          <Alert
            color="orange"
            variant="light"
            role="alert"
            icon={<IconAlertTriangle aria-hidden />}
            style={{ overflowWrap: 'anywhere' }}
          >
            {TOO_MANY_REMOVALS}
          </Alert>
        )}
      </>
    );
    // Danger (skill `tomiyama-design`): filled red with white text, as "Remover presença".
    // Disabled above the limit, with the reason written above it.
    action = (
      <StepButton
        ref={confirmButton}
        {...verdictButtonProps('negative')}
        disabled={tooMany}
        loading={sending}
        onClick={() => {
          onConfirm(list.exams);
        }}
      >
        {closeRemovingLabel(count)}
      </StepButton>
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
            error instanceof ApiError && error.status === 403 ? 'Sem permissão' : texts.failure
          }
          style={{ overflowWrap: 'anywhere' }}
        >
          {errorMessage(error)}
        </Alert>
      )}
      <Group justify="flex-end" gap="sm">
        <StepButton ref={firstButton} variant="default" onClick={onCancel} disabled={sending}>
          {terminal ? 'Fechar' : 'Cancelar'}
        </StepButton>
        {action}
      </Group>
    </Stack>
  );
}

/**
 * Confirmation of "Encerrar" / "Reabrir" (§ 6.5, RN016): `PUT /events/{id}` with only the other
 * status, `{ status }`, also on a new try (#221). Without `name` the API keeps the stored one,
 * so closing or reopening from a list read before another examiner renamed the event does not
 * write the old name over the new one (the date never changes and is not sent either). The
 * answer carries the name the API read at the start of the request, the current one save for a
 * rename written in the same instant (`backend/README.md`, "Nome opcional no `PUT /events/{id}`").
 * Closing blocks attendance and marking. An open event with exams in progress is
 * not closed by the `PUT` (RN008a, #198): before offering "Encerrar", the dialog counts them
 * (`GET /events/{id}/exams`, once per opening) and, with any, says so and offers "Encerrar mesmo
 * assim" (#211). That leads to a second step in the same dialog ("Encerrar evento e remover
 * presenças"), which lists the students whose exam is in progress and closes removing their
 * attendances (`POST /events/{id}/close`, RN020), all or nothing. A failed count leaves the
 * confirmation as before. The API decides; its message stays in the dialog (403, 404 of an event
 * deleted meanwhile, 409, 503) and a new try may go, except after the refusals that say the
 * situation changed (and the 404 of the list of the second step), which leave only "Fechar". The
 * buttons of the second step ignore the activation for a moment after they appear, so a double
 * click on "Encerrar mesmo assim" does not reach them (`StepButton`).
 *
 * Self-contained, for any screen with an event (events list, exam day): it sends the requests
 * itself, with one request at a time (`useSendLock`, also while it fades out after a change
 * that worked, #88). `useUpdateEvent` and `useCloseEventRemoving` update the events list and
 * what is cached under the event.
 */
export function ChangeEventStatusDialog({
  ref,
  event,
  opened,
  fullScreen,
  onClose,
  onChanged,
  onExamsGone,
  onClosed,
}: Props) {
  const update = useUpdateEvent();
  const closeRemoving = useCloseEventRemoving();
  const lock = useSendLock();
  const sending = update.isPending || closeRemoving.isPending;

  const [shown, setShown] = useState<ExamEvent | null>(opened ? event : null);
  const [error, setError] = useState<unknown>(null);
  const [step, setStep] = useState<ClosingStep>('confirm');
  const [wasOpened, setWasOpened] = useState(opened);
  // Counts the openings: each one counts the exams in progress again (the content remounts).
  const [opening, setOpening] = useState(0);
  // A new opening starts from the event as it is now, without the error of the previous one,
  // on the first step.
  if (opened !== wasOpened) {
    setWasOpened(opened);
    if (opened) {
      setShown(event);
      setError(null);
      setStep('confirm');
      setOpening((count) => count + 1);
    }
  } else if (opened && event !== null && event.id !== shown?.id) {
    setShown(event);
    setError(null);
    setStep('confirm');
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
      // Only the status (#221): the cached name may be older than the stored one.
      { id: shown.id, input: { status: nextStatus(shown.status) } },
      {
        onSuccess: (saved) => {
          // No new PUT while the dialog fades out: until `onExitTransitionEnd`.
          lock.keepUntilClosed();
          onChanged(saved, 0);
        },
        onError: (failure) => {
          // The dialog stays open with the API message: a new try may go.
          lock.release();
          setError(failure);
        },
      },
    );
  };

  /** "Encerrar mesmo assim": nothing is sent, the second step reads the list. */
  const toRemovals = () => {
    if (lock.held() || sending) return;
    setError(null);
    setStep('removals');
  };

  const closeRemovingAttendances = (exams: readonly ExamWithMarkCount[]) => {
    if (!shown || sending || !lock.take()) return;
    setError(null);
    const examIds = exams.map((exam) => exam.id);
    closeRemoving.mutate(
      {
        id: shown.id,
        input: {
          remove_attendance_of: exams.map((exam) => ({
            student_id: exam.student_id,
            exam_id: exam.id,
          })),
        },
      },
      {
        onSuccess: (result) => {
          // No new POST while the dialog fades out: until `onExitTransitionEnd`.
          lock.keepUntilClosed();
          if (examIds.length > 0) onExamsGone?.(examIds);
          onChanged(result.event, result.removed_count);
        },
        onError: (failure) => {
          // The dialog stays open with the API message.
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

  const closing = shown !== null && nextStatus(shown.status) === 'CLOSED';
  const texts = statusChangeTexts(shown ? nextStatus(shown.status) : 'CLOSED');
  const removing = closing && step === 'removals';
  const contentProps = {
    texts,
    sending,
    error,
    onCancel: requestClose,
    onConfirm: confirm,
  };

  let content: ReactNode = null;
  if (shown && removing) {
    content = (
      <RemovalsContent
        key={`${shown.id}:${String(opening)}:removals`}
        event={shown}
        active={opened}
        texts={texts}
        sending={sending}
        error={error}
        onCancel={requestClose}
        onConfirm={closeRemovingAttendances}
      />
    );
  } else if (shown && closing) {
    content = (
      <ClosingContent
        key={`${shown.id}:${String(opening)}`}
        event={shown}
        {...contentProps}
        onCloseAnyway={toRemovals}
      />
    );
  } else if (shown) {
    content = <StatusChangeContent event={shown} check={null} {...contentProps} />;
  }

  return (
    <Modal
      ref={ref}
      opened={opened}
      onClose={requestClose}
      title={removing ? CLOSE_REMOVING_TITLE : texts.title}
      centered
      fullScreen={fullScreen}
      closeOnEscape={!sending}
      closeOnClickOutside={!sending}
      returnFocus={false}
      onExitTransitionEnd={closed}
      closeButtonProps={{ 'aria-label': 'Fechar', disabled: sending }}
    >
      {content}
    </Modal>
  );
}
