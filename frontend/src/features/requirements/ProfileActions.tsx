import { Button, Group, Stack, Text } from '@mantine/core';
import { IconInfoCircle, IconPencil, IconPlus, IconTrash } from '@tabler/icons-react';
import { useId, type Ref } from 'react';

import { PROFILE_LIMIT_REASON } from './profileText';

interface Props {
  /** The profiles reached the limit (3, the main one included): "Novo perfil" is not offered. */
  atLimit: boolean;
  onNew: () => void;
  newButtonRef?: Ref<HTMLButtonElement>;
  /**
   * "Renomear", for the profile shown; absent when it is not offered (the main profile, a profile
   * being deleted: `canRename`).
   */
  onRename?: () => void;
  renameButtonRef?: Ref<HTMLButtonElement>;
  /**
   * "Excluir", for the profile shown; absent when it is not offered (the main profile, a copy
   * going on, a profile already being deleted: `canDelete`).
   */
  onDelete?: () => void;
  deleteButtonRef?: Ref<HTMLButtonElement>;
}

/**
 * The actions on the requirement profiles, under the select (§ 6.5, #144), in this order: "Novo
 * perfil", for any examiner; "Renomear" and "Excluir" for the profile shown when they are offered
 * ("Excluir" only opens the confirmation: the `light` red of a secondary danger button, skill
 * `tomiyama-design`, as "Excluir aluno"). The buttons wrap on a narrow screen. With 3 profiles
 * "Novo perfil" is disabled, with the reason on a line of its own under the buttons, the API's
 * message (§ 6.5): a creation the API would refuse is not offered, and the reason is read with
 * the button (its description). The limit does not touch "Renomear" nor "Excluir".
 */
export function ProfileActions({
  atLimit,
  onNew,
  newButtonRef,
  onRename,
  renameButtonRef,
  onDelete,
  deleteButtonRef,
}: Props) {
  const reasonId = useId();
  return (
    <Stack gap="xs">
      <Group gap="sm" wrap="wrap" align="center" data-profile-actions>
        <Button
          ref={newButtonRef}
          variant="default"
          leftSection={<IconPlus size={18} aria-hidden />}
          disabled={atLimit}
          aria-describedby={atLimit ? reasonId : undefined}
          onClick={onNew}
          style={{ flex: 'none' }}
        >
          Novo perfil
        </Button>
        {onRename && (
          <Button
            ref={renameButtonRef}
            variant="default"
            leftSection={<IconPencil size={18} aria-hidden />}
            onClick={onRename}
            style={{ flex: 'none' }}
          >
            Renomear
          </Button>
        )}
        {onDelete && (
          <Button
            ref={deleteButtonRef}
            variant="light"
            color="red"
            leftSection={<IconTrash size={18} aria-hidden />}
            onClick={onDelete}
            style={{ flex: 'none' }}
          >
            Excluir
          </Button>
        )}
      </Group>
      {atLimit && (
        <Group gap={6} wrap="nowrap" align="flex-start" data-profile-limit>
          {/* Decorative: the sentence says why. */}
          <IconInfoCircle size={18} aria-hidden style={{ flex: 'none', marginTop: 1 }} />
          <Text
            id={reasonId}
            component="span"
            size="sm"
            style={{ minWidth: 0, overflowWrap: 'anywhere' }}
          >
            {PROFILE_LIMIT_REASON}
          </Text>
        </Group>
      )}
    </Stack>
  );
}
