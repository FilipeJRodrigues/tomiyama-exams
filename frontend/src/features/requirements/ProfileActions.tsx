import { Button, Group, Text } from '@mantine/core';
import { IconInfoCircle, IconPlus } from '@tabler/icons-react';
import { useId, type Ref } from 'react';

import { PROFILE_LIMIT_REASON } from './profileText';

interface Props {
  /** The profiles reached the limit (3, the main one included): "Novo perfil" is not offered. */
  atLimit: boolean;
  onNew: () => void;
  newButtonRef?: Ref<HTMLButtonElement>;
}

/**
 * The actions on the requirement profiles, under the select (§ 6.5, #144): "Novo perfil", for any
 * examiner. With 3 profiles the button is disabled with the reason written beside it, the API's
 * message (§ 6.5): a creation the API would refuse is not offered, and the reason is read with the
 * button (its description).
 */
export function ProfileActions({ atLimit, onNew, newButtonRef }: Props) {
  const reasonId = useId();
  return (
    <Group gap="sm" wrap="wrap" align="center">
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
      {atLimit && (
        <Group gap={6} wrap="nowrap" align="flex-start" style={{ flex: '1 1 16rem', minWidth: 0 }}>
          {/* Decorative: the sentence says why. */}
          <IconInfoCircle size={18} aria-hidden style={{ flex: 'none', marginTop: 1 }} />
          <Text id={reasonId} component="span" size="sm" style={{ overflowWrap: 'anywhere' }}>
            {PROFILE_LIMIT_REASON}
          </Text>
        </Group>
      )}
    </Group>
  );
}
