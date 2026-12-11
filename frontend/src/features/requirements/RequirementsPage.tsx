import { Alert, Button, Group, Modal, NativeSelect, Stack, Text } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconAlertCircle, IconAlertTriangle, IconCircleCheck, IconPlus } from '@tabler/icons-react';
import { useEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react';

import { errorMessage } from '../../api/client';
import {
  MSG_PROFILE_NOT_FOUND,
  compareRequirements,
  profileIdOf,
  useBelts,
  useCreateRequirement,
  useCreateRequirementProfile,
  useDeleteRequirement,
  useDeleteRequirementProfile,
  useRenameRequirementProfile,
  useRequirementProfileReread,
  useRequirementProfiles,
  useRequirements,
  useResumeRequirementProfileCopy,
  useResumeRequirementProfileDeletion,
  useSessionDeletions,
  useUpdateRequirement,
} from '../../api/queries';
import {
  MAIN_PROFILE,
  MAIN_PROFILE_ID,
  type Belt,
  type Requirement,
  type RequirementInput,
  type RequirementKind,
  type RequirementProfile,
  type RequirementProfileCreateInput,
  type RequirementProfileRenameInput,
  type RequirementProfileStatus,
} from '../../api/types';
import { PageTitle } from '../../app/PageTitle';
import { MOBILE_QUERY } from '../../app/breakpoints';
import { useAuth } from '../../auth/useAuth';
import { useSendLock } from '../../lib/sendLock';
import { sortBelts } from '../belts/beltText';
import { focusIfLost } from '../exam/focus';
import { LoadError, LoadingState } from '../students/screenStates';
import { useRetryFocus } from '../students/useRetryFocus';
import { DeleteProfileDialog, type DeleteProfileState } from './DeleteProfileDialog';
import { DeleteRequirementDialog } from './DeleteRequirementDialog';
import { NewProfileDialog, type NewProfileState } from './NewProfileDialog';
import { ProfileActions } from './ProfileActions';
import { ProfilePicker } from './ProfilePicker';
import { RenameProfileDialog, type RenameProfileState } from './RenameProfileDialog';
import { RequirementForm } from './RequirementForm';
import { RequirementsCards, RequirementsTable } from './RequirementsList';
import {
  MAX_REQUIREMENT_PROFILES,
  RESUME_COPY_FAILURE_TITLE,
  RESUME_DELETION_FAILURE_TITLE,
  canDelete,
  canRename,
  copyResumedNotice,
  deletionResumedNotice,
  deletionStartedNotice,
  isProfileMoving,
  profileCreatedNotice,
  profileDeletedNotice,
  profileRenamedNotice,
  profileState,
  readOnlyReason,
} from './profileText';
import {
  KIND_OPTIONS,
  formValuesOf,
  isRequirementKind,
  newFormValues,
} from './requirementFormModel';
import { countSummary, defaultBeltId, emptyLabel, kindLabel } from './requirementText';
import { ACTION_ATTRIBUTE, actionButton, actionKey } from './rowActions';

const TITLE_ID = 'requirements-title';

const KIND_FILTER_OPTIONS = [{ value: '', label: 'Todos' }, ...KIND_OPTIONS];

interface EditorState {
  /** `null`: a new item. */
  requirement: Requirement | null;
  /**
   * The profile of the item, or of the new one: the one shown when the dialog opened. A new
   * try after the profile went away goes to it again (and the API refuses), never to the
   * profile the screen went back to.
   */
  profileId: string;
  opened: boolean;
  /** New key on every opening: the form starts again from the item (or blank). */
  key: number;
}

/** The profile shown and its status, as the last render saw them. */
interface SeenProfile {
  id: string;
  status: RequirementProfileStatus;
}

/** Whether the items of the profile are offered for change (see `readOnlyReason`). */
interface ShownProfile {
  id: string;
  editable: boolean;
}

interface DeleteState {
  requirement: Requirement;
  opened: boolean;
}

/**
 * A refusal of "Retomar cópia" or "Retomar exclusão", shown while the profile it is about is the
 * one shown.
 */
interface ResumeRefusal {
  profileId: string;
  error: unknown;
  /** "Não foi possível retomar a cópia" or "… a exclusão". */
  title: string;
}

interface FiltersProps {
  belts: readonly Belt[];
  beltId: string;
  kind: RequirementKind | null;
  onBelt: (beltId: string) => void;
  onKind: (kind: RequirementKind | null) => void;
}

/** Belt and kind of the list (§ 6.5); enums as selects with pt-BR labels. */
function Filters({ belts, beltId, kind, onBelt, onKind }: FiltersProps) {
  return (
    <Group gap="md" align="flex-end" wrap="wrap">
      <NativeSelect
        label="Faixa"
        data={sortBelts(belts).map((belt) => ({ value: belt.id, label: belt.name }))}
        value={beltId}
        onChange={(event) => {
          onBelt(event.currentTarget.value);
        }}
        miw={200}
      />
      <NativeSelect
        label="Tipo"
        data={KIND_FILTER_OPTIONS}
        value={kind ?? ''}
        onChange={(event) => {
          const { value } = event.currentTarget;
          onKind(isRequirementKind(value) ? value : null);
        }}
        miw={160}
      />
    </Group>
  );
}

/**
 * § 6.5 requirements screen (examiners): the items of one profile (default: the main one,
 * #144) and one belt in sheet order, filtered by belt (default Branca/Cinza) and kind, with
 * create, edit and delete dialogs (RN017, checked by the API; its messages are shown as they
 * come). The main profile is read only for who is not the admin master, and a profile copying
 * or being deleted for everyone; a copy or a deletion going on is read again every few seconds.
 * Any examiner creates a profile ("Novo perfil", up to 3 in all) and resumes a stalled copy
 * ("Retomar cópia"); the screen then shows the profile, copying. Any examiner renames the profile
 * shown when it is not the main one nor being deleted ("Renomear"), also while it copies, and
 * deletes it when it is not the main one, ready or with its copy stalled ("Excluir", #144 step
 * 4c-2): the profile stays shown, "Excluindo…", until it leaves the list (a 404), and then the
 * screen goes back to the main one with the notice that it was deleted; a stalled deletion is
 * resumed ("Retomar exclusão").
 */
export function RequirementsPage() {
  const { user } = useAuth();
  const isMaster = user?.isMaster ?? false;
  const belts = useBelts();
  const profiles = useRequirementProfiles();
  const deletionOf = useSessionDeletions();
  const isMobile = useMediaQuery(MOBILE_QUERY, false, { getInitialValueInEffect: false });
  const [chosenProfileId, setChosenProfileId] = useState<string>(MAIN_PROFILE_ID);
  /** The chosen profile went away: the notice, until another profile is chosen or it closes. */
  const [profileGone, setProfileGone] = useState(false);
  /** What was just done on the profile shown ("Requisito criado.", the end of its copy). */
  const [notice, setNotice] = useState<string | null>(null);
  const [chosenBeltId, setChosenBeltId] = useState<string | null>(null);
  const [kind, setKind] = useState<RequirementKind | null>(null);
  const beltId = chosenBeltId ?? (belts.data ? defaultBeltId(belts.data) : undefined);

  // Until the profiles come (or if they fail), the main one: its list needs no wait.
  const profileOptions: readonly RequirementProfile[] = profiles.data ?? [MAIN_PROFILE];
  const chosenProfile = profileOptions.find((item) => item.id === chosenProfileId);
  const mainProfile = profileOptions.find((item) => item.id === MAIN_PROFILE_ID) ?? MAIN_PROFILE;
  // The chosen profile is no longer among the profiles: another examiner deleted it (a 404 of
  // its list or of its reread takes it out, see `useRequirements`). The screen goes back to the
  // main one for good, with the notice: a late list that still has it does not bring it back.
  // A notice about that profile ("Requisito criado.", the end of its copy) goes with it: the
  // screen shows the main one now. When this session asked for the deletion (its 202, or the 404
  // of "Retomar exclusão"), the profile went away as asked: the notice says it was deleted, a
  // success, instead of the warning. (Profiles not there at all, as while they load again after
  // the cache was emptied, are not proof of anything: the main one is shown meanwhile.)
  if (
    profiles.data !== undefined &&
    chosenProfile === undefined &&
    chosenProfileId !== MAIN_PROFILE_ID
  ) {
    const deleted = deletionOf(chosenProfileId);
    setChosenProfileId(MAIN_PROFILE_ID);
    setProfileGone(deleted === undefined);
    setNotice(deleted === undefined ? null : profileDeletedNotice(deleted));
  }
  const profile = chosenProfile ?? mainProfile;
  const editable = readOnlyReason(profile, isMaster) === null;
  // While its copy or its deletion goes on: the progress, the end of the copy, the 404 at the
  // end of the deletion.
  useRequirementProfileReread(profile.id, isProfileMoving(profile));
  const requirements = useRequirements(
    { profile_id: profile.id, belt_id: beltId, kind: kind ?? undefined },
    !!beltId,
  );

  const create = useCreateRequirement();
  const update = useUpdateRequirement();
  const remove = useDeleteRequirement();
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [deleting, setDeleting] = useState<DeleteState | null>(null);

  // A copy that ends while the screen shows it is announced: the items may be changed now.
  const [seenProfile, setSeenProfile] = useState<SeenProfile>({
    id: profile.id,
    status: profile.status,
  });
  if (seenProfile.id !== profile.id || seenProfile.status !== profile.status) {
    if (
      seenProfile.id === profile.id &&
      seenProfile.status === 'COPYING' &&
      profile.status === 'READY'
    ) {
      setNotice(`Cópia do perfil “${profile.name}” concluída.`);
    }
    setSeenProfile({ id: profile.id, status: profile.status });
  }

  const titleRef = useRef<HTMLHeadingElement>(null);
  const profileSelectRef = useRef<HTMLSelectElement>(null);
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const deleteRef = useRef<HTMLDivElement>(null);
  const openings = useRef(0);
  /** Id of the item just created, to give its edit button the focus. */
  const createdId = useRef<string | null>(null);
  /** Last row button with the focus, to find it again after a change of layout. */
  const lastAction = useRef<string | null>(null);
  /** Each dialog's lock: also held while it closes after a request that worked (#88). */
  const editorLock = useSendLock();
  const deleteLock = useSendLock();

  const createProfile = useCreateRequirementProfile();
  const resumeCopy = useResumeRequirementProfileCopy();
  const [newProfile, setNewProfile] = useState<NewProfileState | null>(null);
  const [resumeRefusal, setResumeRefusal] = useState<ResumeRefusal | null>(null);
  const newProfileLock = useSendLock();
  /** One "Retomar cópia" at a time: a double click sends one request. */
  const resumeLock = useSendLock();
  const newProfileButtonRef = useRef<HTMLButtonElement>(null);
  const newProfileRef = useRef<HTMLDivElement>(null);
  const resumeButtonRef = useRef<HTMLButtonElement>(null);
  /** The dialog created the profile: once it is gone, the focus goes to the select. */
  const profileCreated = useRef(false);
  /**
   * "Retomar cópia" (or "Retomar exclusão", the same button ref) got its answer: a lost focus
   * goes back to it (or to the select).
   */
  const resumeSettled = useRef(false);
  /** Whether "Retomar cópia" or "Retomar exclusão" was on the screen at the last render. */
  const resumeShown = useRef(false);
  /** The profile shown at the last render: the answer of a resume may come after a change. */
  const shownNow = useRef(profile.id);

  const renameProfile = useRenameRequirementProfile();
  const [renaming, setRenaming] = useState<RenameProfileState | null>(null);
  /** One rename at a time: a double click or Enter twice sends one `PUT`. */
  const renameLock = useSendLock();
  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const renameRef = useRef<HTMLDivElement>(null);

  const removeProfile = useDeleteRequirementProfile();
  const resumeDeletion = useResumeRequirementProfileDeletion();
  const [profileDeletion, setProfileDeletion] = useState<DeleteProfileState | null>(null);
  /** One `DELETE` at a time from the dialog: a double click or Enter twice sends one. */
  const profileDeletionLock = useSendLock();
  /** One "Retomar exclusão" at a time: a double click sends one request. */
  const resumeDeletionLock = useSendLock();
  const profileDeleteButtonRef = useRef<HTMLButtonElement>(null);
  const profileDeletionRef = useRef<HTMLDivElement>(null);
  /**
   * A dialog of the screen is on it (also while it fades out): it keeps the focus, and gives it
   * back when it closes. Meanwhile no effect of the page moves the focus (§ 6.7): a change of the
   * profile shown (the profile gone after a 404, being deleted after a 409 or a 202, its deletion
   * ended), a change of layout or the end of a resume does not take a focus lost inside the dialog
   * (a button disabled while sending) to the page behind it.
   */
  const holdsFocus =
    editor !== null ||
    deleting !== null ||
    newProfile !== null ||
    renaming !== null ||
    profileDeletion !== null;
  /** `holdsFocus` as the last commit saw it, for the effects that do not run on every render. */
  const heldFocus = useRef(holdsFocus);
  // Before the effects that read it.
  useEffect(() => {
    heldFocus.current = holdsFocus;
  });
  // "Tentar de novo" of a load error. Also waits for the requirements, read once the belts come.
  const retryFocus = useRetryFocus([belts, requirements], titleRef, { held: holdsFocus });
  const profilesRetryFocus = useRetryFocus([profiles], profileSelectRef, { held: holdsFocus });

  const saving = create.isPending || update.isPending;
  const beltsById = new Map((belts.data ?? []).map((belt) => [belt.id, belt]));

  // Table and cards are different elements: a focus on a row button would fall on the page
  // when the width crosses the phone breakpoint (zoom, rotation). It goes to the same button;
  // with a dialog open it stays where it is (the dialog gives it back to the row when it closes).
  useEffect(() => {
    if (heldFocus.current) return;
    if (lastAction.current) focusIfLost(actionButton(lastAction.current));
  }, [isMobile]);

  useEffect(() => {
    shownNow.current = profile.id;
  });

  // "Retomar cópia" or "Retomar exclusão" got its answer (its button was disabled while it went,
  // and a browser takes the focus away from it), or it went away with the focus on it (the copy
  // or the deletion goes on again, the copy ended, the profile is being deleted or gone): a lost
  // focus goes back to it, or else to the select, which says the profile's state (§ 6.7). Before
  // the effect below, which would take it to the title.
  useEffect(() => {
    const shown = resumeButtonRef.current !== null;
    const left = resumeShown.current && !shown;
    resumeShown.current = shown;
    if (!resumeSettled.current && !left) return;
    resumeSettled.current = false;
    if (holdsFocus) return;
    focusIfLost([resumeButtonRef.current, profileSelectRef.current, titleRef.current]);
  });

  // The list, its row buttons and "Novo requisito" change with the profile shown and with what
  // it allows (another profile chosen, the chosen one gone, a copy that ended, a deletion that
  // started): a focus lost with them goes to the title (§ 6.7). When the profile that left is
  // one this session deleted, it goes to the select instead, which says the profile shown now.
  // Only on such a change, never on the first load; a focus the user has elsewhere (the select)
  // stays, and so does a focus lost inside an open dialog (the dialog gives it back when it
  // closes).
  const shownProfile = useRef<ShownProfile>({ id: profile.id, editable });
  useEffect(() => {
    const before = shownProfile.current;
    if (before.id === profile.id && before.editable === editable) return;
    shownProfile.current = { id: profile.id, editable };
    if (holdsFocus) return;
    const deletedHere = before.id !== profile.id && deletionOf(before.id) !== undefined;
    focusIfLost(deletedHere ? [profileSelectRef.current, titleRef.current] : titleRef.current);
  });

  const chooseProfile = (profileId: string) => {
    setNotice(null);
    setProfileGone(false);
    setResumeRefusal(null);
    setChosenProfileId(profileId);
  };

  const openNewProfile = () => {
    createProfile.reset();
    newProfileLock.release();
    profileCreated.current = false;
    openings.current += 1;
    setNewProfile({ opened: true, key: openings.current });
  };

  const closeNewProfile = () => {
    // Nothing closes the dialog while the profile is on its way to the API.
    if (newProfileLock.held() || createProfile.isPending) return;
    setNewProfile((current) => current && { ...current, opened: false });
  };

  /**
   * The dialog is gone: the focus goes to the select, which shows the new profile, or back to
   * "Novo perfil" (unless it is no longer offered: the limit was reached meanwhile).
   */
  const newProfileClosed = () => {
    newProfileLock.closed();
    setNewProfile(null);
    const newButton = newProfileButtonRef.current;
    focusIfLost(
      [
        profileCreated.current || newButton?.disabled ? null : newButton,
        profileSelectRef.current,
        titleRef.current,
      ],
      { leaving: [newProfileRef.current] },
    );
  };

  const submitNewProfile = (input: RequirementProfileCreateInput) => {
    if (!newProfile || createProfile.isPending || !newProfileLock.take()) return;
    createProfile.mutate(input, {
      onSuccess: (created) => {
        // No new POST while the dialog fades out: until `newProfileClosed`.
        newProfileLock.keepUntilClosed();
        profileCreated.current = true;
        // The screen shows the new profile, copying: read only, read again every 5 s.
        chooseProfile(created.id);
        setNotice(profileCreatedNotice(created));
        setNewProfile((current) => current && { ...current, opened: false });
      },
      // The dialog stays open with the API message: a new try may go.
      onError: newProfileLock.release,
    });
  };

  const openRename = () => {
    renameProfile.reset();
    renameLock.release();
    openings.current += 1;
    setRenaming({ profile, opened: true, key: openings.current });
  };

  const closeRename = () => {
    // Nothing closes the dialog while the name is on its way to the API.
    if (renameLock.held() || renameProfile.isPending) return;
    setRenaming((current) => current && { ...current, opened: false });
  };

  /**
   * The dialog is gone: the focus goes back to "Renomear", or, when it is no longer offered (the
   * profile gone, being deleted), to the select, which says the profile shown.
   */
  const renameClosed = () => {
    renameLock.closed();
    setRenaming(null);
    focusIfLost([renameButtonRef.current, profileSelectRef.current, titleRef.current], {
      leaving: [renameRef.current],
    });
  };

  const submitRename = (input: RequirementProfileRenameInput) => {
    if (!renaming || renameProfile.isPending || !renameLock.take()) return;
    const profileId = renaming.profile.id;
    renameProfile.mutate(
      { id: profileId, input },
      {
        onSuccess: (renamed) => {
          // No new PUT while the dialog fades out: until `renameClosed`.
          renameLock.keepUntilClosed();
          // The profile stays chosen, under its new name.
          if (shownNow.current === profileId) setNotice(profileRenamedNotice(renamed));
          setRenaming((current) => current && { ...current, opened: false });
        },
        // The dialog stays open with the API message (a new try may go, or only "Fechar").
        onError: renameLock.release,
      },
    );
  };

  const resume = () => {
    if (resumeCopy.isPending || !resumeLock.take()) return;
    const profileId = profile.id;
    setNotice(null);
    setResumeRefusal(null);
    resumeCopy.mutate(profileId, {
      onSuccess: (resumed) => {
        if (shownNow.current === profileId) setNotice(copyResumedNotice(resumed));
      },
      // The API message stays under the select (the profiles reload on a 409; a 404 takes the
      // profile away), and "Retomar cópia" stays while the copy is stalled (a 503): a new try may
      // go.
      onError: (error) => {
        setResumeRefusal({ profileId, error, title: RESUME_COPY_FAILURE_TITLE });
      },
      onSettled: () => {
        resumeLock.release();
        resumeSettled.current = true;
      },
    });
  };

  /** "Retomar exclusão": the same `DELETE` again, for a stalled deletion. */
  const resumeProfileDeletion = () => {
    if (resumeDeletion.isPending || !resumeDeletionLock.take()) return;
    const profileId = profile.id;
    setNotice(null);
    setResumeRefusal(null);
    resumeDeletion.mutate(profileId, {
      onSuccess: (resumed) => {
        if (shownNow.current === profileId) setNotice(deletionResumedNotice(resumed));
      },
      // The API message stays under the select (the profiles reload on a 409), and "Retomar
      // exclusão" stays while the deletion is stalled (a 503): a new try may go. A 404 is the end
      // of the deletion: the profile goes away, with the notice that it was deleted.
      onError: (error) => {
        setResumeRefusal({ profileId, error, title: RESUME_DELETION_FAILURE_TITLE });
      },
      onSettled: () => {
        resumeDeletionLock.release();
        resumeSettled.current = true;
      },
    });
  };

  const openProfileDeletion = () => {
    removeProfile.reset();
    profileDeletionLock.release();
    openings.current += 1;
    setProfileDeletion({ profile, opened: true, key: openings.current });
  };

  const closeProfileDeletion = () => {
    // Nothing closes the dialog while the `DELETE` is on its way.
    if (profileDeletionLock.held() || removeProfile.isPending) return;
    setProfileDeletion((current) => current && { ...current, opened: false });
  };

  /**
   * The dialog is gone: the focus goes back to "Excluir", or, when it is no longer offered (the
   * deletion started, the profile gone or copying again), to the select, which says the profile
   * shown and its state.
   */
  const profileDeletionClosed = () => {
    profileDeletionLock.closed();
    setProfileDeletion(null);
    focusIfLost([profileDeleteButtonRef.current, profileSelectRef.current, titleRef.current], {
      leaving: [profileDeletionRef.current],
    });
  };

  const confirmProfileDeletion = () => {
    if (!profileDeletion || removeProfile.isPending || !profileDeletionLock.take()) return;
    const profileId = profileDeletion.profile.id;
    removeProfile.mutate(profileId, {
      onSuccess: (deleted) => {
        // No new `DELETE` while the dialog fades out: until `profileDeletionClosed`.
        profileDeletionLock.keepUntilClosed();
        // The profile stays chosen, "Excluindo…" (or "Exclusão parada"), read only.
        if (shownNow.current === profileId) {
          setNotice(deletionStartedNotice(deleted));
          setResumeRefusal(null);
        }
        setProfileDeletion((current) => current && { ...current, opened: false });
      },
      // The dialog stays open with the API message (a new try may go, or only "Fechar").
      onError: profileDeletionLock.release,
    });
  };

  const closeResumeRefusal = () => {
    setResumeRefusal(null);
    // The close button went away with the refusal.
    window.setTimeout(() => {
      focusIfLost([resumeButtonRef.current, profileSelectRef.current, titleRef.current]);
    }, 0);
  };

  const closeProfileGone = () => {
    setProfileGone(false);
    // The close button went away with the notice.
    window.setTimeout(() => {
      focusIfLost(titleRef.current);
    }, 0);
  };

  const rememberAction = (event: FocusEvent<HTMLDivElement>) => {
    const key = event.target.getAttribute(ACTION_ATTRIBUTE);
    if (key) lastAction.current = key;
  };

  const openEditor = (requirement: Requirement | null) => {
    create.reset();
    update.reset();
    setNotice(null);
    editorLock.release();
    createdId.current = null;
    openings.current += 1;
    setEditor({
      requirement,
      profileId: requirement ? profileIdOf(requirement) : profile.id,
      opened: true,
      key: openings.current,
    });
  };

  const closeEditor = () => {
    // Nothing closes the dialog while the item is on its way to the API.
    if (editorLock.held() || saving) return;
    setEditor((current) => current && { ...current, opened: false });
  };

  /** The dialog is gone: the focus goes back to the row (or to "Novo requisito"). */
  const editorClosed = () => {
    editorLock.closed();
    const editedId = editor?.requirement?.id ?? createdId.current;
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

  const savedNotice = (saved: Requirement, created: boolean): string => {
    const base = created ? 'Requisito criado' : 'Requisito salvo';
    const outside = saved.belt_id !== beltId || (kind !== null && saved.kind !== kind);
    if (!outside) return `${base}.`;
    const beltName = beltsById.get(saved.belt_id)?.name ?? 'escolhida';
    return `${base} na faixa ${beltName} (${kindLabel(saved.kind)}), fora do filtro atual.`;
  };

  const save = (input: RequirementInput) => {
    if (!editor || saving || !editorLock.take()) return;
    const current = editor.requirement;
    const done = {
      onSuccess: (saved: Requirement) => {
        // No new request while the dialog fades out: until `editorClosed`.
        editorLock.keepUntilClosed();
        if (!current) createdId.current = saved.id;
        setNotice(savedNotice(saved, current === null));
        setEditor((state) => state && { ...state, opened: false });
      },
      // The dialog stays open with the API message: a new try may go.
      onError: editorLock.release,
    };
    if (current) update.mutate({ id: current.id, input }, done);
    else create.mutate({ ...input, profile_id: editor.profileId }, done);
  };

  const openDelete = (requirement: Requirement) => {
    remove.reset();
    setNotice(null);
    deleteLock.release();
    setDeleting({ requirement, opened: true });
  };

  const closeDelete = () => {
    if (deleteLock.held() || remove.isPending) return;
    setDeleting((current) => current && { ...current, opened: false });
  };

  /** The confirmation is gone: back to the row's button, or to the title once deleted. */
  const deleteClosed = () => {
    deleteLock.closed();
    const id = deleting?.requirement.id;
    setDeleting(null);
    focusIfLost([id ? actionButton(actionKey('delete', id)) : null, titleRef.current], {
      leaving: [deleteRef.current],
    });
  };

  const confirmDelete = () => {
    if (!deleting || remove.isPending || !deleteLock.take()) return;
    remove.mutate(deleting.requirement.id, {
      onSuccess: () => {
        // No new DELETE while the confirmation fades out: until `deleteClosed`.
        deleteLock.keepUntilClosed();
        setNotice('Requisito excluído.');
        setDeleting((current) => current && { ...current, opened: false });
      },
      // The confirmation stays open with the API message: a new try may go.
      onError: deleteLock.release,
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
  let filters: ReactNode = null;
  let picker: ReactNode = null;
  if (belts.data === undefined && belts.isError) {
    content = (
      <LoadError
        title="Não foi possível carregar as faixas"
        error={belts.error}
        retrying={belts.isFetching}
        onRetry={() => void belts.refetch()}
        retryFocus={retryFocus}
      />
    );
  } else if (belts.data === undefined) {
    content = <LoadingState label="Carregando faixas…" />;
  } else if (!beltId) {
    content = <Text>Nenhuma faixa cadastrada.</Text>;
  } else {
    const refused = resumeRefusal !== null && resumeRefusal.profileId === profile.id;
    const resumeRequest = profileState(profile) === 'deleteStalled' ? resumeDeletion : resumeCopy;
    picker = (
      <ProfilePicker
        profiles={profileOptions}
        profile={profile}
        isMaster={isMaster}
        onChange={chooseProfile}
        selectRef={profileSelectRef}
        onResume={resume}
        onResumeDeletion={resumeProfileDeletion}
        resuming={resumeRequest.isPending && resumeRequest.variables === profile.id}
        resumeRef={resumeButtonRef}
        loadError={
          profiles.data === undefined &&
          profiles.isError && (
            <LoadError
              compact
              title="Não foi possível carregar os perfis de requisitos"
              error={profiles.error}
              retrying={profiles.isFetching}
              onRetry={() => void profiles.refetch()}
              retryFocus={profilesRetryFocus}
            />
          )
        }
      >
        {refused && (
          <Alert
            color="red"
            variant="light"
            role="alert"
            icon={<IconAlertCircle aria-hidden />}
            title={resumeRefusal.title}
            withCloseButton
            closeButtonLabel="Fechar aviso"
            onClose={closeResumeRefusal}
          >
            {errorMessage(resumeRefusal.error)}
          </Alert>
        )}
        {profiles.data !== undefined && (
          <ProfileActions
            atLimit={profiles.data.length >= MAX_REQUIREMENT_PROFILES}
            onNew={openNewProfile}
            newButtonRef={newProfileButtonRef}
            onRename={canRename(profile) ? openRename : undefined}
            renameButtonRef={renameButtonRef}
            onDelete={canDelete(profile) ? openProfileDeletion : undefined}
            deleteButtonRef={profileDeleteButtonRef}
          />
        )}
      </ProfilePicker>
    );
    filters = (
      <Filters
        belts={belts.data}
        beltId={beltId}
        kind={kind}
        onBelt={setChosenBeltId}
        onKind={setKind}
      />
    );
    if (requirements.data === undefined && requirements.isError) {
      content = (
        <LoadError
          title="Não foi possível carregar os requisitos"
          error={requirements.error}
          retrying={requirements.isFetching}
          onRetry={() => void requirements.refetch()}
          retryFocus={retryFocus}
        />
      );
    } else if (requirements.data === undefined) {
      content = <LoadingState label="Carregando requisitos…" />;
    } else if (requirements.data.length === 0) {
      content = <Text>{emptyLabel(kind, { copying: profile.status === 'COPYING' })}</Text>;
    } else {
      const items = [...requirements.data].sort(compareRequirements);
      const List = isMobile ? RequirementsCards : RequirementsTable;
      content = (
        <Stack gap="sm" onFocus={rememberAction}>
          <Text size="sm" c="dimmed">
            {countSummary(items.map((item) => item.kind))}
          </Text>
          <List
            requirements={items}
            labelledBy={TITLE_ID}
            actions={editable ? { onEdit: openEditor, onDelete: openDelete } : undefined}
          />
        </Stack>
      );
    }
  }

  const editorTitle = editor?.requirement ? 'Editar requisito' : 'Novo requisito';
  const deletingBelt = deleting ? beltsById.get(deleting.requirement.belt_id)?.name : undefined;

  return (
    <Stack gap="md">
      <Group justify="space-between" gap="sm">
        <PageTitle order={1} size="h2" id={TITLE_ID} ref={titleRef} tabIndex={-1}>
          Requisitos
        </PageTitle>
        {beltId && belts.data && editable && (
          <Button
            ref={newButtonRef}
            leftSection={<IconPlus size={18} aria-hidden />}
            onClick={() => {
              openEditor(null);
            }}
          >
            Novo requisito
          </Button>
        )}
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
      {profileGone && (
        <Alert
          color="orange"
          variant="light"
          role="alert"
          icon={<IconAlertTriangle aria-hidden />}
          title={MSG_PROFILE_NOT_FOUND}
          withCloseButton
          closeButtonLabel="Fechar aviso"
          onClose={closeProfileGone}
        >
          O perfil escolhido pode ter sido excluído. A lista mostra agora o perfil principal.
        </Alert>
      )}
      {picker}
      {filters}
      {content}
      <Modal
        ref={editorRef}
        opened={editor?.opened ?? false}
        onClose={closeEditor}
        title={editorTitle}
        centered
        size="lg"
        fullScreen={isMobile}
        closeOnEscape={!saving}
        closeOnClickOutside={!saving}
        // The row may have moved (new order, other belt): `editorClosed` gives the focus back.
        returnFocus={false}
        onExitTransitionEnd={editorClosed}
        closeButtonProps={{ 'aria-label': 'Fechar', disabled: saving }}
      >
        {editor && belts.data && beltId && (
          <RequirementForm
            key={editor.key}
            belts={belts.data}
            initialValues={
              editor.requirement ? formValuesOf(editor.requirement) : newFormValues(beltId, kind)
            }
            isNew={editor.requirement === null}
            label={editorTitle}
            error={editor.requirement ? update.error : create.error}
            saving={saving}
            onSubmit={save}
            onCancel={closeEditor}
          />
        )}
      </Modal>
      <NewProfileDialog
        ref={newProfileRef}
        state={newProfile}
        fullScreen={isMobile}
        profiles={profileOptions}
        error={createProfile.error}
        saving={createProfile.isPending}
        onSubmit={submitNewProfile}
        onClose={closeNewProfile}
        onClosed={newProfileClosed}
      />
      <RenameProfileDialog
        ref={renameRef}
        state={renaming}
        fullScreen={isMobile}
        profiles={profileOptions}
        error={renameProfile.error}
        saving={renameProfile.isPending}
        onSubmit={submitRename}
        onClose={closeRename}
        onClosed={renameClosed}
      />
      <DeleteProfileDialog
        ref={profileDeletionRef}
        state={profileDeletion}
        fullScreen={isMobile}
        deleting={removeProfile.isPending}
        error={removeProfile.error}
        onConfirm={confirmProfileDeletion}
        onClose={closeProfileDeletion}
        onClosed={profileDeletionClosed}
      />
      <DeleteRequirementDialog
        ref={deleteRef}
        requirement={deleting?.requirement ?? null}
        beltName={deletingBelt}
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
