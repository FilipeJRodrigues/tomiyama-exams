import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconCircleCheck, IconPlus } from '@tabler/icons-react';
import { useEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react';

import {
  compareEvents,
  eventHasExams,
  useCreateEvent,
  useDeleteEvent,
  useEvents,
  useUpdateEvent,
} from '../../api/queries';
import type { ExamEvent } from '../../api/types';
import { PageTitle } from '../../app/PageTitle';
import { MOBILE_QUERY } from '../../app/breakpoints';
import { useSendLock } from '../../lib/sendLock';
import { focusIfLost } from '../exam/focus';
import { LoadError, LoadingState } from '../students/screenStates';
import { useRetryFocus } from '../students/useRetryFocus';
import { ChangeEventStatusDialog } from './ChangeEventStatusDialog';
import { DeleteEventDialog } from './DeleteEventDialog';
import { EventForm } from './EventForm';
import { EventsCards, EventsTable } from './EventsList';
import {
  createInputOf,
  eventValuesOf,
  newEventValues,
  updateInputOf,
  type EventFormValues,
} from './eventFormModel';
import { statusChangeNotice } from './eventStatusChange';
import { ACTION_ATTRIBUTE, actionButton, actionKey } from './rowActions';

const TITLE_ID = 'events-title';

interface EditorState {
  /** `null`: a new event. */
  event: ExamEvent | null;
  opened: boolean;
  /** New key on every opening: the form starts again from the event (or blank). */
  key: number;
}

interface DeleteState {
  event: ExamEvent;
  opened: boolean;
}

/** "Encerrar" / "Reabrir" of a row: the event as the list showed it. */
interface StatusState {
  event: ExamEvent;
  opened: boolean;
}

/**
 * § 6.5 events screen (examiners): the events from the most recent to the oldest, with create,
 * edit (name, status and requirement profile; a closed event may be reopened; the date never
 * changes; the status and the profile go only when changed in the form, #212, #144; the profile is
 * read only once the event has exams), "Encerrar" / "Reabrir" (a confirmation of the status
 * alone; with exams in progress, the closing that removes their attendances, #211) and delete
 * dialogs. RN016 is checked by the API; its messages are shown as they come.
 */
export function EventsPage() {
  const events = useEvents();
  const isMobile = useMediaQuery(MOBILE_QUERY, false, { getInitialValueInEffect: false });

  const create = useCreateEvent();
  const update = useUpdateEvent();
  const remove = useDeleteEvent();
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [deleting, setDeleting] = useState<DeleteState | null>(null);
  const [changing, setChanging] = useState<StatusState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const titleRef = useRef<HTMLHeadingElement>(null);
  const retryFocus = useRetryFocus([events], titleRef);
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const deleteRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const openings = useRef(0);
  /** Id of the event just created, to give its edit button the focus. */
  const createdId = useRef<string | null>(null);
  /** Last row button with the focus, to find it again after a change of layout. */
  const lastAction = useRef<string | null>(null);
  /**
   * The element of the list with the focus (a row button, the table region), or `null` once
   * the focus left the list. An element taken off the screen fires no blur that reaches React,
   * so it stays here, out of the document: the list took the focus away with it.
   */
  const listFocus = useRef<Element | null>(null);
  /** Each dialog's lock: also held while it closes after a request that worked (#88). */
  const editorLock = useSendLock();
  const deleteLock = useSendLock();

  const saving = create.isPending || update.isPending;

  // Table and cards are different elements: a focus on a row button would fall on the page
  // when the width crosses the phone breakpoint (zoom, rotation). It goes to the same button.
  useEffect(() => {
    if (lastAction.current) focusIfLost(actionButton(lastAction.current));
  }, [isMobile]);

  // The list changed (a reload, an event deleted elsewhere, the 404 of a read that arrived after
  // its dialog closed, #211) or its layout did, and the element with the focus left the screen:
  // the focus fell on the page and goes to the title (§ 6.7). After the effect above, which
  // gives a row button its focus back in the other layout. A focus the examiner put elsewhere
  // stays (`focusIfLost`).
  useEffect(() => {
    const focused = listFocus.current;
    if (focused === null || focused.isConnected) return;
    listFocus.current = null;
    focusIfLost(titleRef.current);
  }, [events.data, isMobile]);

  const listFocused = (event: FocusEvent<HTMLDivElement>) => {
    listFocus.current = event.target;
    const key = event.target.getAttribute(ACTION_ATTRIBUTE);
    if (key) lastAction.current = key;
  };

  /** The focus went to a dialog, another control or out of the window: not the list's now. */
  const listBlurred = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node && event.currentTarget.contains(next))) listFocus.current = null;
  };

  const openEditor = (event: ExamEvent | null) => {
    create.reset();
    update.reset();
    setNotice(null);
    editorLock.release();
    createdId.current = null;
    openings.current += 1;
    setEditor({ event, opened: true, key: openings.current });
  };

  const closeEditor = () => {
    // Nothing closes the dialog while the event is on its way to the API.
    if (editorLock.held() || saving) return;
    setEditor((current) => current && { ...current, opened: false });
  };

  /** The dialog is gone: the focus goes back to the row (or to "Novo evento"). */
  const editorClosed = () => {
    editorLock.closed();
    const editedId = editor?.event?.id ?? createdId.current;
    setEditor(null);
    focusIfLost(
      [
        editedId ? actionButton(actionKey('edit', editedId)) : null,
        newButtonRef.current,
        titleRef.current,
      ],
      { leaving: [editorRef.current] },
    );
  };

  const save = (values: EventFormValues) => {
    if (!editor || saving || !editorLock.take()) return;
    const current = editor.event;
    const done = {
      onSuccess: (saved: ExamEvent) => {
        // No new request while the dialog fades out: until `editorClosed`.
        editorLock.keepUntilClosed();
        if (!current) createdId.current = saved.id;
        setNotice(current ? 'Evento salvo.' : 'Evento criado.');
        setEditor((state) => state && { ...state, opened: false });
      },
      // The dialog stays open with the API message: a new try may go.
      onError: editorLock.release,
    };
    // `current` is the event as the list showed it when the dialog opened (the form's initial
    // values): the status and the profile go only if the examiner changed them from that one
    // (RN016, #212, #144).
    if (current) {
      update.mutate({ id: current.id, input: updateInputOf(values, eventValuesOf(current)) }, done);
    } else {
      create.mutate(createInputOf(values), done);
    }
  };

  const openDelete = (event: ExamEvent) => {
    remove.reset();
    setNotice(null);
    deleteLock.release();
    setDeleting({ event, opened: true });
  };

  const closeDelete = () => {
    if (deleteLock.held() || remove.isPending) return;
    setDeleting((current) => current && { ...current, opened: false });
  };

  /** The confirmation is gone: back to the row's button, or to the title once deleted. */
  const deleteClosed = () => {
    deleteLock.closed();
    const id = deleting?.event.id;
    setDeleting(null);
    focusIfLost([id ? actionButton(actionKey('delete', id)) : null, titleRef.current], {
      leaving: [deleteRef.current],
    });
  };

  const confirmDelete = () => {
    if (!deleting || remove.isPending || !deleteLock.take()) return;
    remove.mutate(deleting.event.id, {
      onSuccess: () => {
        // No new DELETE while the confirmation fades out: until `deleteClosed`.
        deleteLock.keepUntilClosed();
        setNotice('Evento excluído.');
        setDeleting((current) => current && { ...current, opened: false });
      },
      // The confirmation stays open with the API message: a new try may go.
      onError: deleteLock.release,
    });
  };

  const openStatusChange = (event: ExamEvent) => {
    setNotice(null);
    setChanging({ event, opened: true });
  };

  /** The dialog only asks while nothing is on its way (it keeps its own lock). */
  const closeStatusChange = () => {
    setChanging((current) => current && { ...current, opened: false });
  };

  /** "Evento encerrado." (with the attendances the closing removed, #211) or "… reaberto.". */
  const statusChanged = (saved: ExamEvent, removedCount: number) => {
    setNotice(statusChangeNotice(saved.status, removedCount));
    closeStatusChange();
  };

  /** The confirmation is gone: back to the row's button (now the other action), or the title. */
  const statusChangeClosed = () => {
    const id = changing?.event.id;
    setChanging(null);
    focusIfLost([id ? actionButton(actionKey('status', id)) : null, titleRef.current], {
      leaving: [statusRef.current],
    });
  };

  const closeNotice = () => {
    setNotice(null);
    // The close button went away with the notice.
    window.setTimeout(() => {
      focusIfLost(titleRef.current);
    }, 0);
  };

  let content: ReactNode;
  if (events.data === undefined && events.isError) {
    content = (
      <LoadError
        title="Não foi possível carregar os eventos"
        error={events.error}
        retrying={events.isFetching}
        onRetry={() => void events.refetch()}
        retryFocus={retryFocus}
      />
    );
  } else if (events.data === undefined) {
    content = <LoadingState label="Carregando eventos…" />;
  } else if (events.data.length === 0) {
    content = <Text>Nenhum evento cadastrado.</Text>;
  } else {
    const items = [...events.data].sort(compareEvents);
    const List = isMobile ? EventsCards : EventsTable;
    content = (
      <Stack gap="sm" onFocus={listFocused} onBlur={listBlurred}>
        <List
          events={items}
          labelledBy={TITLE_ID}
          onEdit={openEditor}
          onChangeStatus={openStatusChange}
          onDelete={openDelete}
        />
      </Stack>
    );
  }

  const editorTitle = editor?.event ? 'Editar evento' : 'Novo evento';

  return (
    <Stack gap="md">
      <Group justify="space-between" gap="sm">
        <PageTitle order={1} size="h2" id={TITLE_ID} ref={titleRef} tabIndex={-1}>
          Eventos
        </PageTitle>
        <Button
          ref={newButtonRef}
          leftSection={<IconPlus size={18} aria-hidden />}
          onClick={() => {
            openEditor(null);
          }}
        >
          Novo evento
        </Button>
      </Group>
      {notice !== null && (
        <Alert
          color="green"
          variant="light"
          role="status"
          icon={<IconCircleCheck aria-hidden />}
          withCloseButton
          closeButtonLabel="Fechar aviso"
          onClose={closeNotice}
        >
          {notice}
        </Alert>
      )}
      {content}
      <Modal
        ref={editorRef}
        opened={editor?.opened ?? false}
        onClose={closeEditor}
        title={editorTitle}
        centered
        fullScreen={isMobile}
        closeOnEscape={!saving}
        closeOnClickOutside={!saving}
        // The row may have moved (new event in the middle): `editorClosed` gives the focus back.
        returnFocus={false}
        onExitTransitionEnd={editorClosed}
        closeButtonProps={{ 'aria-label': 'Fechar', disabled: saving }}
      >
        {editor && (
          <EventForm
            key={editor.key}
            initialValues={editor.event ? eventValuesOf(editor.event) : newEventValues()}
            isNew={editor.event === null}
            // As the list showed the event when the dialog opened, like the loaded values: a
            // reload with the dialog open does not change the field under the examiner (#144).
            profileLocked={editor.event ? eventHasExams(editor.event) : false}
            label={editorTitle}
            error={editor.event ? update.error : create.error}
            saving={saving}
            onSubmit={save}
            onCancel={closeEditor}
          />
        )}
      </Modal>
      <ChangeEventStatusDialog
        ref={statusRef}
        event={changing?.event ?? null}
        opened={changing?.opened ?? false}
        fullScreen={isMobile}
        onClose={closeStatusChange}
        onChanged={statusChanged}
        onClosed={statusChangeClosed}
      />
      <DeleteEventDialog
        ref={deleteRef}
        event={deleting?.event ?? null}
        opened={deleting?.opened ?? false}
        deleting={remove.isPending}
        error={remove.error}
        fullScreen={isMobile}
        onConfirm={confirmDelete}
        onClose={closeDelete}
        onClosed={deleteClosed}
      />
    </Stack>
  );
}
