import { Badge, Button, Group, NativeSelect, Stack, Text } from '@mantine/core';
import {
  IconAlertTriangle,
  IconCopy,
  IconLock,
  IconRefresh,
  IconTrash,
  type Icon,
} from '@tabler/icons-react';
import type { ReactNode, Ref } from 'react';

import type { RequirementProfile } from '../../api/types';
import classes from './ProfilePicker.module.css';
import {
  profileOptionLabel,
  profileSeal,
  profileState,
  readOnlyReason,
  type ProfileState,
} from './profileText';

interface SealLook {
  color: string;
  Icon: Icon | null;
}

/**
 * The seal of each state: the text says it, the color and the icon only reinforce it (§ 6.7).
 * A stall is a warning (orange); nothing here is red, which is only for errors and danger.
 */
const SEAL_LOOKS: Record<Exclude<ProfileState, 'ready'>, SealLook> = {
  main: { color: 'primary', Icon: null },
  copying: { color: 'gray', Icon: IconCopy },
  copyStalled: { color: 'orange', Icon: IconAlertTriangle },
  deleting: { color: 'gray', Icon: IconTrash },
  deleteStalled: { color: 'orange', Icon: IconAlertTriangle },
};

interface Props {
  /** The options, in the order of the API (the main profile first, then by name). */
  profiles: readonly RequirementProfile[];
  /** The profile the list shows. */
  profile: RequirementProfile;
  isMaster: boolean;
  onChange: (profileId: string) => void;
  selectRef?: Ref<HTMLSelectElement>;
  /** "Retomar cópia", beside the "Cópia parada" seal, while the copy shown is stalled (#144). */
  onResume?: () => void;
  /**
   * "Retomar exclusão", beside the "Exclusão parada" seal, while the deletion shown is stalled
   * (#144, step 4c-2): the same place and the same ref as "Retomar cópia" (only one is shown).
   */
  onResumeDeletion?: () => void;
  /** The resume (of the copy or of the deletion) is on its way: the button shows it. */
  resuming?: boolean;
  resumeRef?: Ref<HTMLButtonElement>;
  /** What goes under the select and its state (the profile actions, a refusal). */
  children?: ReactNode;
  /** The load error of the profiles, under the select (the main one is there meanwhile). */
  loadError?: ReactNode;
}

/**
 * The profile of the requirements screen (§ 6.5, #144): a select of the profiles, with the seal
 * of the shown one ("Principal", "Copiando… (N de M)", "Cópia parada", "Excluindo…",
 * "Exclusão parada") and, when its items are read only, a lock with the reason. Both are the
 * select's description, under it: a screen reader says them with the select (§ 6.7). The
 * progress is not a live region: it changes every few seconds while the copy goes on. A stalled
 * copy has "Retomar cópia" beside its seal (#144, step 4b), and a stalled deletion "Retomar
 * exclusão" (step 4c-2), outside the description: a button read as the select's state would have
 * no role. It comes right after the select (the next Tab stop), and `ProfilePicker.module.css`
 * shows it between the seal and the reason.
 */
export function ProfilePicker({
  profiles,
  profile,
  isMaster,
  onChange,
  selectRef,
  onResume,
  onResumeDeletion,
  resuming = false,
  resumeRef,
  children,
  loadError,
}: Props) {
  const state = profileState(profile);
  const seal = profileSeal(profile);
  const look = state === 'ready' ? null : SEAL_LOOKS[state];
  const reason = readOnlyReason(profile, isMaster);
  const SealIcon = look?.Icon ?? null;

  const description =
    seal !== null || reason !== null ? (
      <>
        {seal !== null && look && (
          <Badge
            variant="light"
            color={look.color}
            size="lg"
            leftSection={SealIcon && <SealIcon size={16} aria-hidden />}
            className={classes.seal}
          >
            {seal}
          </Badge>
        )}
        {reason !== null && (
          <Group gap={6} wrap="nowrap" align="flex-start" className={classes.reason}>
            {/* Decorative: the sentence says the items are read only. */}
            <IconLock size={18} aria-hidden style={{ flex: 'none', marginTop: 1 }} />
            <Text component="span" size="sm" style={{ overflowWrap: 'anywhere' }}>
              {reason}
            </Text>
          </Group>
        )}
      </>
    ) : undefined;

  let resumeAction: { label: string; onClick: () => void } | null = null;
  if (state === 'copyStalled' && onResume) {
    resumeAction = { label: 'Retomar cópia', onClick: onResume };
  } else if (state === 'deleteStalled' && onResumeDeletion) {
    resumeAction = { label: 'Retomar exclusão', onClick: onResumeDeletion };
  }
  const resumeButton = resumeAction && (
    <Button
      ref={resumeRef}
      variant="default"
      leftSection={<IconRefresh size={18} aria-hidden />}
      loading={resuming}
      onClick={resumeAction.onClick}
      className={classes.resume}
    >
      {resumeAction.label}
    </Button>
  );

  return (
    <Stack gap="xs">
      <NativeSelect
        ref={selectRef}
        label="Perfil de requisitos"
        data={profiles.map((item) => ({ value: item.id, label: profileOptionLabel(item) }))}
        value={profile.id}
        onChange={(event) => {
          onChange(event.currentTarget.value);
        }}
        description={description}
        // Under the select: the seal and the lock line, on one line with the resume button.
        inputWrapperOrder={['label', 'input', 'description', 'error']}
        descriptionProps={{ component: 'div', 'data-profile-state': state }}
        // "Retomar cópia" or "Retomar exclusão" right after the select, outside its description.
        inputContainer={(input) => (
          <>
            {input}
            {resumeButton}
          </>
        )}
        classNames={{ root: classes.picker, description: classes.state }}
        miw={200}
        maw={480}
      />
      {children}
      {loadError}
    </Stack>
  );
}
