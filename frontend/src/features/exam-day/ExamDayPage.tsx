import {
  Alert,
  Button,
  Card,
  Group,
  NativeSelect,
  SegmentedControl,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconCircleCheck,
  IconClipboardList,
  IconLock,
  IconLockOpen,
  IconPlus,
  IconSearch,
  IconUserCheck,
  IconUserMinus,
} from '@tabler/icons-react';
import { useEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { Link, useSearchParams } from 'react-router';

import { errorMessage } from '../../api/client';
import {
  isAlreadyConfirmed,
  useBelts,
  useConfirmAttendance,
  useEventExams,
  useEvents,
  useStudents,
} from '../../api/queries';
import type { Belt, ExamEvent, ExamStatus, ExamView, StudentView } from '../../api/types';
import { PageTitle } from '../../app/PageTitle';
import { MOBILE_QUERY } from '../../app/breakpoints';
import { examPath, paths } from '../../app/navigation';
import { EVENT_STATUS_LABELS, EXAM_STATUS_LABELS } from '../../lib/labels';
import { ChangeEventStatusDialog } from '../events/ChangeEventStatusDialog';
import {
  nextStatus,
  statusChangeButtonText,
  statusChangeLabel,
  statusChangeNotice,
} from '../events/eventStatusChange';
import { focusIfLost, focusIsLost } from '../exam/focus';
import { TOUCH_TARGET } from '../exam/touch';
import { LoadError, LoadingState } from '../students/screenStates';
import { BeltCell, Field, StatusText } from '../students/studentCells';
import { ageLabel, dateLabel, nextExamLabel, studentStatus } from '../students/studentText';
import { useRetryFocus } from '../students/useRetryFocus';
import { RemoveAttendanceDialog, type RemovalTarget } from './RemoveAttendanceDialog';
import {
  EVENT_PARAM,
  FILTER_LABELS,
  ROSTER_FILTERS,
  buildRoster,
  canRemoveAttendance,
  chooseEvent,
  countByFilter,
  heldElsewhereLabel,
  heldEvent,
  isRosterFilter,
  knownExamIds,
  matchesFilter,
  rosterAction,
  searchRoster,
  visibleExams,
  type RosterEntry,
  type RosterFilter,
} from './examDayModel';

const LIST_LABEL = 'Alunos do evento';
const NO_EXAMS: readonly ExamView[] = [];
const NO_REMOVED_EXAMS: ReadonlySet<string> = new Set();

/**
 * Marks the action buttons and links of a row with what they do and whose they are
 * (`confirm:<student id>`, `open:<id>`, `remove:<id>`), so the focus can find the row's action
 * again after the removal dialog, when the row may have changed (§ 6.7).
 */
const ROW_ACTION_ATTRIBUTE = 'data-roster-action';

type RowActionKind = 'confirm' | 'open' | 'remove';

function rowActionProps(kind: RowActionKind, studentId: string): Record<string, string> {
  return { [ROW_ACTION_ATTRIBUTE]: `${kind}:${studentId}` };
}

/** The row action of this kind for the student, if it is on the screen. */
function rowActionElement(kind: RowActionKind, studentId: string): HTMLElement | null {
  const key = `${kind}:${studentId}`;
  const elements = document.querySelectorAll<HTMLElement>(`[${ROW_ACTION_ATTRIBUTE}]`);
  return Array.from(elements).find((element) => element.dataset.rosterAction === key) ?? null;
}

/** `Exame novembro/2026 · 21/11/2026 · Aberto`. */
function eventLabel(event: ExamEvent): string {
  return `${event.name} · ${dateLabel(event.exam_date)} · ${EVENT_STATUS_LABELS[event.status]}`;
}

/** A link to the events screen, drawn as a button. */
function CreateEventLink() {
  return (
    <Button component={Link} to={paths.events} leftSection={<IconPlus size={18} aria-hidden />}>
      Criar evento
    </Button>
  );
}

function NoEvent({ message }: { message: string }) {
  return (
    <Stack gap="sm" align="flex-start">
      <Text>{message}</Text>
      <CreateEventLink />
    </Stack>
  );
}

/**
 * The chosen event is not in the list (deleted meanwhile, or a link to one that is gone): in
 * the place of its list until the examiner picks an event, never another event on its own.
 */
function MissingEvent() {
  return (
    <Alert color="orange" variant="light" role="alert" icon={<IconAlertTriangle aria-hidden />}>
      O evento escolhido não foi encontrado. Ele pode ter sido apagado. Escolha um evento na lista.
    </Alert>
  );
}

interface EventPickerProps {
  events: ExamEvent[];
  selected: ExamEvent | undefined;
  onChange: (eventId: string) => void;
}

/**
 * Native select: the phone's own picker, and every event (closed ones too) is listed. It grows
 * up to 560 px and keeps at least 18rem beside the "Encerrar" / "Reabrir" button; when both do
 * not fit (phone, 200% zoom), the button wraps to the next line.
 */
function EventPicker({ events, selected, onChange }: EventPickerProps) {
  const options = events.map((event) => ({ value: event.id, label: eventLabel(event) }));
  const data = selected
    ? options
    : [{ value: '', label: 'Nenhum evento escolhido', disabled: true }, ...options];
  return (
    <NativeSelect
      label="Evento"
      data={data}
      value={selected?.id ?? ''}
      maw={560}
      flex="1 1 18rem"
      miw={0}
      onChange={(event) => {
        onChange(event.currentTarget.value);
      }}
    />
  );
}

interface StatusButtonProps {
  ref: Ref<HTMLButtonElement>;
  event: ExamEvent;
  /** Phone layout: a touch target of 44 px (§ 6.7). */
  touch: boolean;
  onClick: () => void;
}

/**
 * "Encerrar evento" (open event) or "Reabrir evento" (closed one), § 6.3 / § 6.5, RN016: opens
 * the same confirmation as the events screen. One element for both: the focus can come back
 * to it after the change, now with the other text.
 */
function StatusButton({ ref, event, touch, onClick }: StatusButtonProps) {
  // "Encerrar" shows the lock it will put on the event; "Reabrir", the open one.
  const Icon = nextStatus(event.status) === 'CLOSED' ? IconLock : IconLockOpen;
  return (
    <Button
      ref={ref}
      variant="default"
      flex="none"
      style={touch ? TOUCH_TARGET : undefined}
      leftSection={<Icon size={18} aria-hidden />}
      aria-label={statusChangeLabel(event)}
      onClick={onClick}
    >
      {statusChangeButtonText(event.status)}
    </Button>
  );
}

/** `Presente · Em andamento`, under the eligibility of a student with an exam. */
function PresenceText({ status }: { status: ExamStatus }) {
  return (
    <Group gap={6} wrap="nowrap" align="flex-start" data-presence={status}>
      <IconUserCheck size={18} aria-hidden style={{ flex: 'none', marginTop: 1 }} />
      <Text component="span" size="sm">
        Presente · {EXAM_STATUS_LABELS[status]}
      </Text>
    </Group>
  );
}

/**
 * The eligibility, and the presence of a student with an exam in the event. A student held by
 * an exam in progress in another event (RN005, #198) gets that line, written as a block: the
 * API refuses the attendance here, so "Elegível" gives way to it (a blocking reason stays).
 * A present student whose exam the list does not bring yet is in progress (`exam_in_progress`).
 */
function SituationCell({ entry }: { entry: RosterEntry }) {
  const status = studentStatus(entry.student);
  const held = entry.heldElsewhere;
  return (
    <Stack gap={4}>
      {!(held && status.kind === 'eligible') && <StatusText status={status} />}
      {held && <StatusText status={{ kind: 'blocked', label: heldElsewhereLabel(held) }} />}
      {entry.present && <PresenceText status={entry.exam?.status ?? 'IN_PROGRESS'} />}
    </Stack>
  );
}

interface ActionHandlers {
  /**
   * True once for the student just confirmed: their "Abrir exame" link takes the focus
   * then, and not again when the row comes back later (search, filter, layout change).
   */
  takeFocus: (studentId: string) => boolean;
  /**
   * `button` is the "Confirmar presença" that was clicked, still mounted when the 201
   * arrives: the link only takes the focus if the user has not moved it elsewhere.
   */
  onConfirmed: (student: StudentView, exam: ExamView, button: HTMLButtonElement | null) => void;
  /** `button` as in `onConfirmed`. */
  onFailed: (student: StudentView, error: unknown, button: HTMLButtonElement | null) => void;
  onStart: (student: StudentView) => void;
  /**
   * True once for the student whose attendance was just refused while the focus was on its
   * "Confirmar presença": the reloaded row brings "Abrir exame" of the exam that holds the
   * student in another event (RN005), and that link takes the focus left on the page. Only
   * until the reload of the refusal is over (see `EventRoster`).
   */
  takeRefusedFocus: (studentId: string) => boolean;
  /** "Remover presença" of the row (RN020): opens the confirmation. */
  onRemove: (entry: RosterEntry) => void;
}

interface ConfirmButtonProps extends ActionHandlers {
  event: ExamEvent;
  student: StudentView;
}

/**
 * "Confirmar presença" (RN005). Loading while the API answers; the ref also stops a
 * second click that arrives before the next render.
 */
function ConfirmButton({ event, student, onConfirmed, onFailed, onStart }: ConfirmButtonProps) {
  const confirm = useConfirmAttendance(event.id);
  const busy = useRef(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const handleClick = async () => {
    if (busy.current) return;
    busy.current = true;
    onStart(student);
    try {
      const exam = await confirm.mutateAsync(student.id);
      onConfirmed(student, exam, buttonRef.current);
    } catch (error) {
      busy.current = false;
      onFailed(student, error, buttonRef.current);
    }
  };

  return (
    <Button
      ref={buttonRef}
      size="sm"
      loading={confirm.isPending}
      aria-label={`Confirmar presença de ${student.full_name}`}
      {...rowActionProps('confirm', student.id)}
      onClick={() => void handleClick()}
    >
      Confirmar presença
    </Button>
  );
}

interface OpenExamLinkProps {
  /** `examPath` of the exam. */
  to: string;
  /** Accessible name: `Abrir exame de {aluno}` (+ ` no evento {nome}` for another event). */
  label: string;
  /** The student of the row. */
  studentId: string;
  /** Asked at every render: true once when the link should take the focus. */
  takeFocus: () => boolean;
}

/** "Abrir exame": a link drawn as a button, to the exam screen (§ 6.4). */
function OpenExamLink({ to, label, studentId, takeFocus }: OpenExamLinkProps) {
  const ref = useRef<HTMLAnchorElement>(null);
  // Every render: the pending focus may arrive with any of them, and is consumed once.
  useEffect(() => {
    if (takeFocus()) ref.current?.focus();
  });
  return (
    <Button
      ref={ref}
      component={Link}
      to={to}
      variant="outline"
      size="sm"
      leftSection={<IconClipboardList size={18} aria-hidden />}
      aria-label={label}
      {...rowActionProps('open', studentId)}
    >
      Abrir exame
    </Button>
  );
}

interface RemoveButtonProps {
  student: StudentView;
  onClick: () => void;
}

/**
 * "Remover presença" (RN020, #199): only opens the confirmation, so a secondary danger button
 * (skill `tomiyama-design`): `light` red, whose text reads at 4.5:1 or more on its own
 * background, at rest and on hover, in both schemes (also on a hovered table row: the background
 * is opaque).
 */
function RemoveButton({ student, onClick }: RemoveButtonProps) {
  return (
    <Button
      variant="light"
      color="red"
      size="sm"
      leftSection={<IconUserMinus size={18} aria-hidden />}
      aria-label={`Remover presença de ${student.full_name}`}
      {...rowActionProps('remove', student.id)}
      onClick={onClick}
    >
      Remover presença
    </Button>
  );
}

interface RowActionProps extends ActionHandlers {
  event: ExamEvent;
  entry: RosterEntry;
}

function RowAction({ event, entry, ...handlers }: RowActionProps) {
  const { student } = entry;
  const held = entry.heldElsewhere && heldEvent(entry.heldElsewhere);
  const action = rosterAction(entry, event);
  if (action === 'confirm') {
    return <ConfirmButton event={event} student={student} {...handlers} />;
  }
  if (action === 'open') {
    // Together; on a narrow card or column the second one wraps to the next line (§ 6.7). The
    // same group with or without "Remover presença": the link stays mounted, and keeps the focus,
    // when a reload takes the button away (exam decided) or brings it. Open or closed event alike
    // (#210).
    return (
      <Group gap="xs" wrap="wrap">
        <OpenExamLink
          to={examPath(event.id, student.id)}
          label={`Abrir exame de ${student.full_name}`}
          studentId={student.id}
          takeFocus={() => handlers.takeFocus(student.id)}
        />
        {canRemoveAttendance(entry) && (
          <RemoveButton
            student={student}
            onClick={() => {
              handlers.onRemove(entry);
            }}
          />
        )}
      </Group>
    );
  }
  // The exam that holds the student in another event (RN005, #198): open or closed event here.
  if (action === 'openElsewhere' && held) {
    return (
      <OpenExamLink
        to={examPath(held.id, student.id)}
        label={`Abrir exame de ${student.full_name} no evento ${held.name}`}
        studentId={student.id}
        takeFocus={() => handlers.takeRefusedFocus(student.id)}
      />
    );
  }
  return null;
}

interface ListProps extends ActionHandlers {
  event: ExamEvent;
  entries: RosterEntry[];
  beltsById: Map<string, Belt>;
}

/**
 * Narrowest width at which the six columns read well. At 768 px the side menu stays open
 * and the table scrolls inside its own focusable region (§ 6.7), never the page.
 */
const TABLE_MIN_WIDTH = 760;

function RosterTable({ event, entries, beltsById, ...handlers }: ListProps) {
  return (
    <Table.ScrollContainer
      type="native"
      minWidth={TABLE_MIN_WIDTH}
      tabIndex={0}
      role="region"
      aria-label="Lista de alunos do evento"
      className="mantine-focus-auto"
    >
      <Table aria-label={LIST_LABEL} verticalSpacing="sm" highlightOnHover>
        <Table.Thead>
          <Table.Tr>
            <Table.Th scope="col">Aluno</Table.Th>
            <Table.Th scope="col">Idade</Table.Th>
            <Table.Th scope="col">Faixa atual</Table.Th>
            <Table.Th scope="col">Próximo exame</Table.Th>
            <Table.Th scope="col">Situação</Table.Th>
            <Table.Th scope="col">Ação</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {entries.map((entry) => (
            <Table.Tr key={entry.student.id}>
              <Table.Th scope="row" fw={500}>
                {entry.student.full_name}
              </Table.Th>
              <Table.Td>{ageLabel(entry.student.age)}</Table.Td>
              <Table.Td>
                <BeltCell
                  student={entry.student}
                  belt={beltsById.get(entry.student.current_belt_id)}
                />
              </Table.Td>
              <Table.Td>{nextExamLabel(entry.student.eligibility)}</Table.Td>
              <Table.Td>
                <SituationCell entry={entry} />
              </Table.Td>
              <Table.Td>
                <RowAction event={event} entry={entry} {...handlers} />
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

function RosterCards({ event, entries, beltsById, ...handlers }: ListProps) {
  return (
    <Stack
      component="ul"
      role="list"
      aria-label={LIST_LABEL}
      gap="sm"
      p={0}
      m={0}
      style={{ listStyle: 'none' }}
    >
      {entries.map((entry) => (
        <Card key={entry.student.id} component="li" withBorder padding="md">
          <Title order={2} size="h4" mb="xs">
            {entry.student.full_name}
          </Title>
          <Stack component="dl" gap="xs" m={0}>
            <Field label="Idade">{ageLabel(entry.student.age)}</Field>
            <Field label="Faixa atual">
              <BeltCell
                student={entry.student}
                belt={beltsById.get(entry.student.current_belt_id)}
              />
            </Field>
            <Field label="Próximo exame">{nextExamLabel(entry.student.eligibility)}</Field>
            <Field label="Situação">
              <SituationCell entry={entry} />
            </Field>
          </Stack>
          {rosterAction(entry, event) !== 'none' && (
            <Group mt="sm">
              <RowAction event={event} entry={entry} {...handlers} />
            </Group>
          )}
        </Card>
      ))}
    </Stack>
  );
}

interface Failure {
  studentName: string;
  message: string;
}

/** A refused "Confirmar presença" that had the focus (or lost it while loading). */
interface RefusedFocus {
  studentId: string;
  /** The button, still mounted when the refusal arrived: whether the reload took it away. */
  button: HTMLButtonElement | null;
}

/** The removal dialog (RN020): whose attendance, and whether the API removed it. */
interface RemovalState {
  target: RemovalTarget;
  opened: boolean;
  /**
   * The 204 came: the focus goes to the row's "Confirmar presença" once it closes, or to the title
   * when the row has none (a closed event, #210).
   */
  removed: boolean;
}

/**
 * Where the closed removal dialog put the focus back, followed while the lists still reload
 * (#199): that row may be the stale one, and lose the action that has the focus.
 */
interface RemovalFocus {
  studentId: string;
  /** The row actions that may take the focus, in order (then the title). */
  kinds: readonly RowActionKind[];
  /** The element that has it. */
  element: Element;
}

/**
 * The list of one event (§ 6.3): active students with the eligibility on the event date
 * (RN015) and the exams already confirmed. Keyed by event, so search, filter and notices
 * start over when the event changes.
 */
interface EventRosterProps {
  event: ExamEvent;
  /** Exams this session created in the event (201 of the confirmation). */
  created: readonly ExamView[];
  onCreated: (exam: ExamView) => void;
  /** Exams this session saw go away (RN020): never shown again (`visibleExams`). */
  removed: ReadonlySet<string>;
  onExamsGone: (examIds: readonly string[]) => void;
  /** The title of the screen: the focus goes there when a notice closes or the list loads. */
  titleRef: RefObject<HTMLHeadingElement | null>;
  /** The events list is being read (a refused confirmation reloads it too). */
  eventsReloading: boolean;
}

function EventRoster({
  event,
  created,
  onCreated,
  removed,
  onExamsGone,
  titleRef,
  eventsReloading,
}: EventRosterProps) {
  const students = useStudents({ active: true, reference_date: event.exam_date });
  const exams = useEventExams(event.id);
  const retryFocus = useRetryFocus([students, exams], titleRef);
  // Belts only feed the decorative color sample; the list does not wait for them.
  const belts = useBelts();
  const isMobile = useMediaQuery(MOBILE_QUERY, false, { getInitialValueInEffect: false });
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<RosterFilter>('all');
  const [failure, setFailure] = useState<Failure | null>(null);
  // The success notice: "Presença de {aluno} confirmada." or "… removida." (RN020).
  const [success, setSuccess] = useState<string | null>(null);
  const [removal, setRemoval] = useState<RemovalState | null>(null);
  const removalDialogRef = useRef<HTMLDivElement>(null);
  // Separate from the notice, and good for the next render only.
  const pendingFocus = useRef<string | null>(null);
  // The last "Confirmar presença" clicked: with two confirmations in flight, only it may
  // take the focus when the focus has fallen to the page body.
  const lastStarted = useRef<string | null>(null);
  // The refused "Confirmar presença" that had the focus (see `takeRefusedFocus`). Kept until
  // the reload of the refusal is over, the reloaded row brings the link or another
  // confirmation starts.
  const refusedFocus = useRef<RefusedFocus | null>(null);
  // Where the removal dialog put the focus back (see `removalClosed`).
  const removalFocus = useRef<RemovalFocus | null>(null);

  // Runs after the children's effects: the link had its chance; it does not wait for a
  // row hidden by the search or the filter.
  useEffect(() => {
    pendingFocus.current = null;
  });

  // The reload of a refusal (`useConfirmAttendance`: students, exams and events) starts before
  // `onFailed`, so the first commit after it with none of them being read is its end. Also
  // after the children's effects: the link of the other event had its chance. If the button
  // went away (the row left the filter or lost its action, RN005), a focus lost with it goes to
  // the title (§ 6.7). A button still there keeps the focus it has; a focus lost otherwise
  // (the notice closed meanwhile) is not this effect's. Either way the refusal is done with the
  // focus: a later reload that brings the link does not pull it.
  const reloading = students.isFetching || exams.isFetching || eventsReloading;
  useEffect(() => {
    const refused = refusedFocus.current;
    if (refused === null || reloading) return;
    refusedFocus.current = null;
    if (refused.button?.isConnected !== true) focusIfLost(titleRef.current);
  });

  /** The row actions of these kinds that are on the screen, in order, then the title. */
  const focusTargets = (studentId: string, kinds: readonly RowActionKind[]) => [
    ...kinds.map((kind) => rowActionElement(kind, studentId)),
    titleRef.current,
  ];

  // The removal dialog closed while the lists were still being read (a refusal that says the
  // situation changed, or the 204, reloads them; "Fechar" may come first, #199): the focus went
  // back to the row as the screen still showed it. When a reload takes away the action that has
  // it ("Remover presença" of an exam now decided, or removed elsewhere; a closed event keeps it
  // since #210), it goes to what the row has now, else to the title, never to the page (§ 6.7).
  // A focus the examiner moved elsewhere stays, and ends the follow-up; so does the end of the
  // reload.
  useEffect(() => {
    const pending = removalFocus.current;
    if (pending === null) return;
    if (!pending.element.isConnected) {
      if (!focusIfLost(focusTargets(pending.studentId, pending.kinds))) {
        removalFocus.current = null;
        return;
      }
      pending.element = document.activeElement ?? pending.element;
    }
    if (!reloading) removalFocus.current = null;
  });

  /**
   * The removal dialog is gone (§ 6.7). After the 204, the focus goes to the row's "Confirmar
   * presença" (the row is back to how it was before the attendance), else to the title (a closed
   * event, #210: the row has no action any more, RN016). After "Cancelar" or "Fechar", back to
   * the row's "Remover presença"; if a refusal changed the row,
   * to what it has now ("Confirmar presença" or "Abrir exame"), else to the title. Followed until
   * the lists are reloaded (the effect above).
   */
  const removalClosed = () => {
    const closing = removal;
    setRemoval(null);
    if (closing === null) return;
    const studentId = closing.target.studentId;
    const kinds: RowActionKind[] = closing.removed ? ['confirm'] : ['remove', 'confirm', 'open'];
    const moved = focusIfLost(focusTargets(studentId, kinds), {
      leaving: [removalDialogRef.current],
    });
    const element = document.activeElement;
    removalFocus.current = moved && element !== null ? { studentId, kinds, element } : null;
  };

  // Rendered with every state of the list: it outlives a reload that empties the list.
  const removalDialog = (
    <RemoveAttendanceDialog
      ref={removalDialogRef}
      target={removal?.target ?? null}
      opened={removal?.opened ?? false}
      fullScreen={isMobile}
      onClose={() => {
        setRemoval((current) => current && { ...current, opened: false });
      }}
      onRemoved={(target) => {
        setFailure(null);
        setSuccess(`Presença de ${target.studentName} removida.`);
        setRemoval((current) => current && { ...current, opened: false, removed: true });
      }}
      onExamsGone={onExamsGone}
      onClosed={removalClosed}
    />
  );

  const closed = event.status !== 'OPEN';
  const closedNotice = closed && (
    <Alert
      color="orange"
      variant="light"
      role="note"
      icon={<IconLock aria-hidden />}
      title="Evento encerrado"
    >
      A presença não pode mais ser confirmada neste evento.
    </Alert>
  );

  // A load error replaces the list only while there is no data yet: a failed background
  // refetch (window focus) keeps the list on screen.
  const loadFailure =
    students.data === undefined && students.isError
      ? students
      : exams.data === undefined && exams.isError
        ? exams
        : null;
  if (loadFailure) {
    return (
      <Stack gap="md">
        {closedNotice}
        <LoadError
          title="Não foi possível carregar os alunos"
          error={loadFailure.error}
          retrying={students.isFetching || exams.isFetching}
          onRetry={() => {
            if (students.isError) void students.refetch();
            if (exams.isError) void exams.refetch();
          }}
          retryFocus={retryFocus}
        />
        {removalDialog}
      </Stack>
    );
  }
  if (students.data === undefined || exams.data === undefined) {
    return (
      <>
        <LoadingState label="Carregando alunos…" />
        {removalDialog}
      </>
    );
  }
  if (students.data.length === 0) {
    return (
      <Stack gap="md">
        {closedNotice}
        <Text>Nenhum aluno ativo.</Text>
        {removalDialog}
      </Stack>
    );
  }

  const beltsById = new Map((belts.data ?? []).map((belt) => [belt.id, belt]));
  const found = searchRoster(
    buildRoster(students.data, visibleExams(exams.data, created, removed), event.id, removed),
    query,
  );
  const counts = countByFilter(found);
  const shown = found.filter((entry) => matchesFilter(entry, filter));

  const handlers: ActionHandlers = {
    takeFocus: (studentId) => {
      if (pendingFocus.current !== studentId) return false;
      pendingFocus.current = null;
      return true;
    },
    onStart: (student) => {
      setFailure(null);
      setSuccess(null);
      pendingFocus.current = null;
      refusedFocus.current = null;
      removalFocus.current = null;
      lastStarted.current = student.id;
    },
    onConfirmed: (student, exam, button) => {
      // The focus follows to "Abrir exame" only if it is still on the clicked button, or
      // was lost to the body (button disabled while loading). If the user went to the
      // search, a filter or another row while waiting, it stays there (§ 6.7).
      const active = document.activeElement;
      const stillHere = button !== null && active === button;
      const lost =
        (active === null || active === document.body) && lastStarted.current === student.id;
      if (stillHere || lost) pendingFocus.current = student.id;
      onCreated(exam);
      setSuccess(`Presença de ${student.full_name} confirmada.`);
    },
    onFailed: (student, error, button) => {
      // Someone else confirmed first: the reloaded list already shows "Abrir exame".
      if (isAlreadyConfirmed(error)) return;
      // The refusal reloads the students (`useConfirmAttendance`). If the student is held by an
      // exam in progress in another event (RN005, a list read before it), the row turns into
      // "Abrir exame" of that exam, and the focus left on the button follows to it. If the row
      // leaves the filter instead ("Elegíveis"), the focus goes to the title once the reload is
      // over (see the effect above).
      const active = document.activeElement;
      const lost =
        (active === null || active === document.body) && lastStarted.current === student.id;
      if ((button !== null && active === button) || lost) {
        refusedFocus.current = { studentId: student.id, button };
      }
      setFailure({ studentName: student.full_name, message: errorMessage(error) });
    },
    takeRefusedFocus: (studentId) => {
      if (refusedFocus.current?.studentId !== studentId) return false;
      refusedFocus.current = null;
      return focusIsLost();
    },
    onRemove: (entry) => {
      // The notices were about an earlier action, and the focus is the new dialog's.
      setFailure(null);
      setSuccess(null);
      removalFocus.current = null;
      setRemoval({
        target: {
          eventId: event.id,
          eventStatus: event.status,
          studentId: entry.student.id,
          studentName: entry.student.full_name,
          examIds: knownExamIds(entry, event.id),
        },
        opened: true,
        removed: false,
      });
    },
  };

  // The close button went away with the notice: the focus goes to the title (§ 6.7).
  const focusTitleOnceClosed = () => {
    window.setTimeout(() => {
      focusIfLost(titleRef.current);
    }, 0);
  };

  const listProps: ListProps = { event, entries: shown, beltsById, ...handlers };
  let list: ReactNode;
  if (shown.length === 0) {
    list = <Text>Nenhum aluno encontrado.</Text>;
  } else if (isMobile) {
    list = <RosterCards {...listProps} />;
  } else {
    list = <RosterTable {...listProps} />;
  }

  return (
    <Stack gap="md">
      {closedNotice}
      <Group align="flex-end" gap="md">
        <TextInput
          type="search"
          label="Buscar por nome"
          value={query}
          w={isMobile ? '100%' : 320}
          leftSection={<IconSearch size={16} aria-hidden />}
          onChange={(change) => {
            setQuery(change.currentTarget.value);
          }}
        />
        <SegmentedControl
          aria-label="Filtrar alunos"
          value={filter}
          fullWidth={isMobile}
          orientation={isMobile ? 'vertical' : 'horizontal'}
          w={isMobile ? '100%' : undefined}
          data={ROSTER_FILTERS.map((value) => ({
            value,
            label: `${FILTER_LABELS[value]} (${String(counts[value])})`,
          }))}
          onChange={(value) => {
            if (isRosterFilter(value)) setFilter(value);
          }}
        />
      </Group>
      {success !== null && (
        <Alert
          color="green"
          variant="light"
          role="status"
          icon={<IconCircleCheck aria-hidden />}
          withCloseButton
          closeButtonLabel="Fechar aviso"
          onClose={() => {
            setSuccess(null);
            focusTitleOnceClosed();
          }}
        >
          {success}
        </Alert>
      )}
      {failure && (
        <Alert
          color="red"
          variant="light"
          role="alert"
          icon={<IconAlertCircle aria-hidden />}
          title={`Não foi possível confirmar a presença de ${failure.studentName}`}
          withCloseButton
          closeButtonLabel="Fechar aviso"
          onClose={() => {
            setFailure(null);
            focusTitleOnceClosed();
          }}
        >
          {failure.message}
        </Alert>
      )}
      {list}
      {removalDialog}
    </Stack>
  );
}

/** "Encerrar" / "Reabrir" of the selected event: the event as the screen showed it. */
interface StatusState {
  event: ExamEvent;
  opened: boolean;
}

/** Success notice of a status change, only shown while its event is the selected one. */
interface StatusNotice {
  eventId: string;
  text: string;
}

/**
 * § 6.3 exam day, examiners only: pick the event (default: the most recent open one,
 * kept in `?evento=`), then confirm attendance or open the exam of each student; a present
 * student whose exam is in progress in the event, open or closed (#210), may have the attendance
 * removed (RN020, with a confirmation that counts the marks that go with the exam). Beside the
 * picker, "Encerrar evento" / "Reabrir evento" (RN016) with the confirmation of the events
 * screen; the event stays selected after the change (it is in `?evento=`). A chosen event that
 * is not in the list (deleted meanwhile, or a link to one that is gone) is said so, and the
 * screen waits for the examiner to pick another: it never moves to one on its own (RN005).
 */
export function ExamDayPage() {
  const events = useEvents();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const retryFocus = useRetryFocus([events], titleRef);
  const isMobile = useMediaQuery(MOBILE_QUERY, false, { getInitialValueInEffect: false });
  const [searchParams, setSearchParams] = useSearchParams();
  const chosenId = searchParams.get(EVENT_PARAM);
  // Whether the last choice was missing: it outlives the id taken out of the URL. Never reset
  // when the picker changes, only by the event it puts in the URL: a render in between, with no
  // event in the URL and no notice, would put the default event there over the examiner's one.
  const [missingBefore, setMissingBefore] = useState(false);
  const choice = events.data ? chooseEvent(events.data, chosenId, missingBefore) : undefined;
  if (choice !== undefined && choice.missing !== missingBefore) {
    setMissingBefore(choice.missing);
  }
  const selected = choice?.event;
  const missing = choice?.missing ?? false;
  // Whether the last commit showed the list of an event (see the focus effect below).
  const listShown = useRef(false);
  // Exams confirmed in this session, by event: a stale reload does not hide them.
  const [createdByEvent, setCreatedByEvent] = useState<Record<string, ExamView[]>>({});
  // Exams this session saw go away (RN020), in any event: a stale reload does not show them.
  const [removedExams, setRemovedExams] = useState<ReadonlySet<string>>(NO_REMOVED_EXAMS);
  const [changing, setChanging] = useState<StatusState | null>(null);
  const [notice, setNotice] = useState<StatusNotice | null>(null);
  const statusButtonRef = useRef<HTMLButtonElement>(null);
  const statusDialogRef = useRef<HTMLDivElement>(null);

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
    setNotice({ eventId: saved.id, text: statusChangeNotice(saved.status, removedCount) });
    closeStatusChange();
  };

  /**
   * Exams this session saw go away (RN020): removed from a row, or by the closing that removed
   * the attendances (#211). Their rows go back to how they were before the attendance at once.
   */
  const examsGone = (examIds: readonly string[]) => {
    setRemovedExams((current) => new Set([...current, ...examIds]));
  };

  /**
   * The confirmation is gone: back to the button (now the other action) while it is still the
   * one of the same event; else (event deleted meanwhile) to the title.
   */
  const statusChangeClosed = () => {
    const id = changing?.event.id;
    setChanging(null);
    const sameEvent = id !== undefined && selected?.id === id;
    focusIfLost([sameEvent ? statusButtonRef.current : null, titleRef.current], {
      leaving: [statusDialogRef.current],
    });
  };

  const closeNotice = () => {
    setNotice(null);
    // The close button went away with the notice.
    window.setTimeout(() => {
      focusIfLost(titleRef.current);
    }, 0);
  };

  const shownNotice = notice !== null && notice.eventId === selected?.id ? notice : null;

  // The URL follows the event on the screen, replacing the entry. The default event goes into
  // it, so it stays on screen after a reload, and also when a refetch shows it was closed in the
  // meantime (RN016). A missing event leaves it: a reload starts over with the default.
  const loaded = choice !== undefined;
  const shownId = selected?.id ?? null;
  useEffect(() => {
    if (!loaded || shownId === chosenId) return;
    setSearchParams(
      (params) => {
        if (shownId === null) params.delete(EVENT_PARAM);
        else params.set(EVENT_PARAM, shownId);
        return params;
      },
      { replace: true },
    );
  }, [loaded, shownId, chosenId, setSearchParams]);

  // The list went away because its event did: a focus lost with it goes to the title (§ 6.7).
  // A focus the examiner put on the picker stays. Not on the first load (a link to a missing
  // event): no list was there, and the first load never moves the focus.
  useEffect(() => {
    if (missing && listShown.current) focusIfLost(titleRef.current);
    listShown.current = selected !== undefined;
  });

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
    content = <NoEvent message="Nenhum evento cadastrado." />;
  } else {
    content = (
      <>
        <Group align="flex-end" gap="sm">
          <EventPicker
            events={events.data}
            selected={selected}
            onChange={(eventId) => {
              setNotice(null);
              setSearchParams((params) => {
                params.set(EVENT_PARAM, eventId);
                return params;
              });
            }}
          />
          {selected && (
            <StatusButton
              ref={statusButtonRef}
              event={selected}
              touch={isMobile}
              onClick={() => {
                openStatusChange(selected);
              }}
            />
          )}
        </Group>
        {shownNotice && (
          <Alert
            color="green"
            variant="light"
            role="status"
            icon={<IconCircleCheck aria-hidden />}
            withCloseButton
            closeButtonLabel="Fechar aviso"
            onClose={closeNotice}
          >
            {shownNotice.text}
          </Alert>
        )}
        {selected ? (
          <EventRoster
            key={selected.id}
            event={selected}
            created={createdByEvent[selected.id] ?? NO_EXAMS}
            titleRef={titleRef}
            eventsReloading={events.isFetching}
            onCreated={(exam) => {
              setCreatedByEvent((current) => ({
                ...current,
                [exam.event_id]: [...(current[exam.event_id] ?? []), exam],
              }));
            }}
            removed={removedExams}
            onExamsGone={examsGone}
          />
        ) : missing ? (
          <MissingEvent />
        ) : (
          <NoEvent message="Nenhum evento aberto." />
        )}
      </>
    );
  }

  return (
    <Stack gap="md">
      <PageTitle order={1} size="h2" ref={titleRef} tabIndex={-1}>
        Dia do exame
      </PageTitle>
      {content}
      <ChangeEventStatusDialog
        ref={statusDialogRef}
        event={changing?.event ?? null}
        opened={changing?.opened ?? false}
        fullScreen={isMobile}
        onClose={closeStatusChange}
        onChanged={statusChanged}
        onExamsGone={examsGone}
        onClosed={statusChangeClosed}
      />
    </Stack>
  );
}
