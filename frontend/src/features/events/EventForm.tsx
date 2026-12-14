import { Alert, Button, Group, Loader, NativeSelect, Stack, Text, TextInput } from '@mantine/core';
import { IconAlertCircle, IconLock } from '@tabler/icons-react';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';

import { ApiError, errorMessage } from '../../api/client';
import {
  isEventProfileLocked,
  isEventProfileUnusable,
  useRequirementProfiles,
} from '../../api/queries';
import type { RequirementProfile } from '../../api/types';
import { READ_ONLY_SELECT_STYLES } from '../../app/readOnlySelect';
import { formatDate } from '../../lib/dates';
import { focusIfLost } from '../exam/focus';
import { LoadError } from '../students/screenStates';
import { useRetryFocus } from '../students/useRetryFocus';
import {
  MAX_EVENT_NAME_LENGTH,
  PROFILES_LOADING,
  PROFILES_LOAD_ERROR,
  PROFILE_HELP,
  PROFILE_LOCKED_REASON,
  STATUS_HELP,
  STATUS_OPTIONS,
  firstInvalidField,
  isEventStatus,
  isProfileRefusal,
  isReadyProfile,
  profileChoiceLabel,
  profileChoices,
  refusedField,
  validateEventForm,
  type EventField,
  type EventFormErrors,
  type EventFormValues,
} from './eventFormModel';

function apiErrorTitle(error: unknown): string {
  return error instanceof ApiError && error.status === 403
    ? 'Sem permissão'
    : 'Não foi possível salvar';
}

/**
 * The focused element when it is a disabled control inside `container` (the profile made read
 * only by the 409 of the lock while the examiner had put the focus on it), or null. Such a focus
 * does nothing: the browsers that apply the HTML "focus fixup" drop it on the page, the others
 * leave it on the control. A read-only input (`readOnly`, like the date on an edit) still takes
 * the focus and is not one.
 */
function disabledFocusIn(container: HTMLElement | null): Element | null {
  const active = document.activeElement;
  if (active === null || container?.contains(active) !== true) return null;
  return active.matches(':disabled') ? active : null;
}

interface Props {
  initialValues: EventFormValues;
  /** A new event chooses its date; an edit shows it read only (it never changes). */
  isNew: boolean;
  /**
   * The event has exams (`has_exams`, as the list showed it when the dialog opened): its profile
   * is read only, with the reason (RN016, § 6.5). Always false for a new event.
   */
  profileLocked: boolean;
  /** Accessible name of the form (the dialog title). */
  label: string;
  /**
   * Error of the last API attempt, or null: a refusal of the profile shows in its field (#144),
   * any other above the fields.
   */
  error: unknown;
  saving: boolean;
  onSubmit: (values: EventFormValues) => void;
  onCancel: () => void;
}

/**
 * Event form of § 6.5 (model in § 3.4), inside the create and edit dialogs. The API checks
 * the fields and RN016, and its message is shown as is.
 *
 * The requirement profile (#144, step 4d): a select of the ready profiles, the main one on a new
 * event and the event's own on an edit, read only (with the reason) once the event has exams. It
 * reads the profiles itself; while they load, or if their load fails, the field keeps the current
 * one and the form may still be saved with it. A refusal of the profile (gone, copying, being
 * deleted, the event got exams, a 400 of the field) shows in the field: the profile chosen goes
 * back to the loaded one when the profiles read again no longer have it ready, and after the 409
 * of the lock the field is read only with the loaded profile, so a new try of the rest of the form
 * no longer sends it. After any refusal, a lost focus goes back into the dialog: to the field of
 * the refusal or to "Salvar" (`refusedField`); a focus on a control the refusal disabled (the
 * profile after the lock) counts as lost.
 */
export function EventForm({
  initialValues,
  isNew,
  profileLocked,
  label,
  error,
  saving,
  onSubmit,
  onCancel,
}: Props) {
  const errorId = useId();
  const fieldPrefix = useId();
  const fieldId = (field: EventField) => `${fieldPrefix}-${field}`;
  const [values, setValues] = useState<EventFormValues>(initialValues);
  const [errors, setErrors] = useState<EventFormErrors>({});
  const profiles = useRequirementProfiles();
  const listed = profiles.data;
  /** The profile the examiner chose, as the list had it then: its name if the list loses it. */
  const [chosenProfile, setChosenProfile] = useState<RequirementProfile | null>(null);
  /** The 409 of the lock came in this dialog: the profile is read only from then on. */
  const [lockRefused, setLockRefused] = useState(false);
  /** The profile of the last save, which a refusal of the profile is about. */
  const [sentProfileId, setSentProfileId] = useState<string | null>(null);
  /** The API error the fields were last adjusted to. */
  const [seenError, setSeenError] = useState<unknown>(null);
  /** A refusal of the profile the examiner changed the field after: its message is gone. */
  const [editedAfter, setEditedAfter] = useState<unknown>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const profileRef = useRef<HTMLSelectElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  /** Where the focus goes once the profiles load after "Tentar de novo". */
  const retryTarget = useRef<HTMLElement | null>(null);

  const readOnlyProfile = profileLocked || lockRefused;
  const hasApiError = error !== null && error !== undefined;
  const profileRefused = hasApiError && isProfileRefusal(error);
  /** The field the last refusal is about, for the focus after it; none: "Salvar". */
  const refused = hasApiError ? refusedField(error) : undefined;

  // A new answer of the API. The 409 of the lock (RN016): nothing was written and the event has
  // exams now, so the profile goes back to the loaded one and is read only; a new try of the rest
  // of the form does not send it. Adjusted while rendering, not in an effect: the refused value is
  // never painted in a read-only field.
  if (error !== seenError) {
    setSeenError(error);
    if (isEventProfileLocked(error)) {
      setLockRefused(true);
      setValues((current) => ({ ...current, profileId: initialValues.profileId }));
    }
  }

  // The profile sent was refused as gone, copying or being deleted, and the profiles read again
  // (a 404 takes it out of them at once; a 409 reads them again) no longer have it ready: the
  // field goes back to the loaded profile (on a new event, the main one), and the message stays.
  // One still ready stays chosen, for a new try.
  if (
    sentProfileId !== null &&
    sentProfileId !== initialValues.profileId &&
    values.profileId === sentProfileId &&
    isEventProfileUnusable(error) &&
    isReadyProfile(listed, sentProfileId) === false
  ) {
    setValues((current) => ({ ...current, profileId: initialValues.profileId }));
  }

  const profileError = profileRefused && error !== editedAfter ? errorMessage(error) : undefined;
  const alertError = hasApiError && !profileRefused;
  const profilesLoading = listed === undefined && !profiles.isError;
  const profilesFailed = listed === undefined && profiles.isError;

  // Any refusal of the API: "Salvar" was disabled while it went (a browser takes the focus away
  // from it, and the dialog's focus trap does not bring it back, so the next Tab would go behind
  // the dialog), so a lost focus goes back into the dialog (§ 6.7): to the field the refusal is
  // about (the profile, or the field of a 400 such as the name's), or else to "Salvar", for a new
  // try (the 409 "Outra alteração…", the 409 of the closing with exams in progress, a 503). The
  // profile read only (the lock) takes no focus: "Salvar" then. A focus on a control of the form
  // that the refusal disabled counts as lost too (the examiner put it on the profile while the
  // save went, and the lock made it read only): this runs right after the answer, while that
  // control still holds it. A focus the examiner put elsewhere in the dialog, on a control that
  // works, stays.
  useEffect(() => {
    if (error === null || error === undefined || saving) return;
    const field = refused === 'profileId' && readOnlyProfile ? undefined : refused;
    focusIfLost(field ? document.getElementById(`${fieldPrefix}-${field}`) : submitRef.current, {
      leaving: [disabledFocusIn(formRef.current)],
    });
  }, [error, saving, refused, readOnlyProfile, fieldPrefix]);

  // Before `useRetryFocus`, whose effect reads it: the field, or "Salvar" when the field is read
  // only (a disabled select takes no focus).
  useEffect(() => {
    retryTarget.current = readOnlyProfile ? submitRef.current : profileRef.current;
  });
  const retryFocus = useRetryFocus([profiles], retryTarget);

  const change = <K extends EventField>(field: K, value: EventFormValues[K]) => {
    setValues((current) => ({ ...current, [field]: value }));
    // The message goes away as soon as the field is edited; submitting checks again.
    setErrors((current) => (current[field] ? { ...current, [field]: undefined } : current));
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const found = validateEventForm(values, { checkDate: isNew });
    setErrors(found);
    const invalid = firstInvalidField(found);
    if (invalid) {
      document.getElementById(fieldId(invalid))?.focus();
      return;
    }
    setSentProfileId(values.profileId);
    onSubmit(values);
  };

  const profileOptions = readOnlyProfile
    ? [
        {
          value: values.profileId,
          label: profileChoiceLabel(values.profileId, listed, chosenProfile),
        },
      ]
    : profileChoices(listed, values.profileId, chosenProfile);
  // The reason of the read-only field, unless the API's own message of the lock says it already.
  const showReason =
    readOnlyProfile && !(profileError !== undefined && isEventProfileLocked(error));

  const showHelp = !readOnlyProfile;
  // The field's description (a screen reader says it with the field): what the profile is for,
  // or why it is read only; and the loading of the profiles.
  const profileDescription =
    showHelp || showReason || profilesLoading ? (
      <Stack gap={4}>
        {showHelp && (
          <Text component="span" inherit style={{ overflowWrap: 'anywhere' }}>
            {PROFILE_HELP}
          </Text>
        )}
        {showReason && (
          <Group gap={6} wrap="nowrap" align="flex-start">
            {/* Decorative: the sentence says the profile is read only. */}
            <IconLock size={16} aria-hidden style={{ flex: 'none', marginTop: 1 }} />
            <Text component="span" inherit style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
              {PROFILE_LOCKED_REASON}
            </Text>
          </Group>
        )}
        {profilesLoading && (
          <Group gap={6} wrap="nowrap" align="center">
            <Loader size={14} aria-hidden style={{ flex: 'none' }} />
            <Text component="span" inherit style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
              {PROFILES_LOADING}
            </Text>
          </Group>
        )}
      </Stack>
    ) : undefined;

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      noValidate
      aria-label={label}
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
          >
            {errorMessage(error)}
          </Alert>
        )}
        <TextInput
          id={fieldId('name')}
          label="Nome"
          description={`Por exemplo, Exame março/2027. Até ${String(MAX_EVENT_NAME_LENGTH)} caracteres.`}
          required
          autoComplete="off"
          value={values.name}
          error={errors.name}
          onChange={(event) => {
            change('name', event.currentTarget.value);
          }}
          data-autofocus
        />
        {isNew ? (
          <TextInput
            id={fieldId('examDate')}
            type="date"
            label="Data do exame"
            description="Referência da idade e da carência dos alunos. Não muda depois da criação."
            required
            value={values.examDate}
            error={errors.examDate}
            onChange={(event) => {
              change('examDate', event.currentTarget.value);
            }}
          />
        ) : (
          <TextInput
            id={fieldId('examDate')}
            label="Data do exame"
            description="Não muda depois da criação."
            readOnly
            value={formatDate(values.examDate)}
          />
        )}
        <NativeSelect
          id={fieldId('status')}
          label="Situação"
          description={STATUS_HELP}
          required
          data={STATUS_OPTIONS}
          value={values.status}
          onChange={(event) => {
            const { value } = event.currentTarget;
            if (isEventStatus(value)) change('status', value);
          }}
        />
        <Stack gap="xs">
          <NativeSelect
            ref={profileRef}
            id={fieldId('profileId')}
            label="Perfil de requisitos"
            description={profileDescription}
            // The reason and the loading line are blocks: not inside a `<p>`.
            descriptionProps={{ component: 'div' }}
            data={profileOptions}
            value={values.profileId}
            disabled={readOnlyProfile}
            styles={readOnlyProfile ? READ_ONLY_SELECT_STYLES : undefined}
            error={profileError}
            // Said when it comes: with the field read only (the lock) the focus cannot go there.
            errorProps={{ role: 'alert', style: { overflowWrap: 'anywhere' } }}
            onChange={(event) => {
              const { value } = event.currentTarget;
              setChosenProfile(listed?.find((profile) => profile.id === value) ?? null);
              change('profileId', value);
              // The API's message was about the profile before this change.
              if (profileRefused) setEditedAfter(error);
            }}
          />
          {profilesFailed && (
            <LoadError
              compact
              title={PROFILES_LOAD_ERROR}
              error={profiles.error}
              retrying={profiles.isFetching}
              onRetry={() => void profiles.refetch()}
              retryFocus={retryFocus}
            />
          )}
        </Stack>
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={onCancel} disabled={saving}>
            Cancelar
          </Button>
          <Button ref={submitRef} type="submit" loading={saving}>
            Salvar
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
