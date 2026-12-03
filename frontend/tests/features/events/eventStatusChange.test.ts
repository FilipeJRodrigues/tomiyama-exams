/**
 * Texts of the closing with exams in progress that removes their attendances (§ 6.5, RN016,
 * RN020, #211): the marks of each student, the destructive button, the notice after the change,
 * and which refusals of `POST /events/{id}/close` leave only "Fechar".
 */
import { describe, expect, it } from 'vitest';

import { ApiError, NETWORK_ERROR_STATUS } from '../../../src/api/client';
import { isClosingRemovalOutdated } from '../../../src/api/queries';
import {
  MAX_REMOVALS_ON_CLOSE,
  TOO_MANY_REMOVALS,
  closeRemovingLabel,
  markCountLabel,
  statusChangeNotice,
} from '../../../src/features/events/eventStatusChange';

describe('texts of the closing with removals (#211)', () => {
  it.each([
    [0, 'nenhuma marcação'],
    [1, '1 marcação'],
    [2, '2 marcações'],
    [139, '139 marcações'],
  ])('rn020 %i marks: "%s"', (count, text) => {
    expect(markCountLabel(count)).toBe(text);
  });

  it('rn020 unknown marks give no text', () => {
    expect(markCountLabel(null)).toBeNull();
  });

  it('rn020 absent marks (an API of before #211, during its deploy) give no text either', () => {
    expect(markCountLabel(undefined)).toBeNull();
  });

  it.each([
    [1, 'Encerrar e remover 1 presença'],
    [2, 'Encerrar e remover 2 presenças'],
    [33, 'Encerrar e remover 33 presenças'],
  ])('rn020 the button for %i: "%s"', (count, text) => {
    expect(closeRemovingLabel(count)).toBe(text);
  });

  it.each([
    ['CLOSED', 0, 'Evento encerrado.'],
    ['CLOSED', 1, 'Evento encerrado. 1 presença removida.'],
    ['CLOSED', 4, 'Evento encerrado. 4 presenças removidas.'],
    ['OPEN', 0, 'Evento reaberto.'],
  ] as const)('rn016 notice of %s with %i removed: "%s"', (status, removed, text) => {
    expect(statusChangeNotice(status, removed)).toBe(text);
  });

  it("rn020 the limit is the API's, in its words", () => {
    expect(MAX_REMOVALS_ON_CLOSE).toBe(33);
    expect(TOO_MANY_REMOVALS).toBe(
      'Não é possível remover mais de 33 presenças ao encerrar o evento. Decida ou remova a presença de alguns alunos primeiro.',
    );
  });
});

describe('refusals of the closing with removals that leave only "Fechar" (#211)', () => {
  it.each([
    [
      409,
      'A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar.',
      true,
    ],
    [409, 'O evento já está encerrado.', true],
    [404, 'Evento não encontrado', true],
    [400, TOO_MANY_REMOVALS, true],
    [409, 'Outra alteração está em andamento. Tente de novo.', false],
    [503, 'Sistema ocupado no momento. Tente de novo em instantes.', false],
    [NETWORK_ERROR_STATUS, 'Não foi possível falar com o servidor.', false],
    [403, 'Esta área é dos examinadores', false],
  ])('rn020 %i "%s": outdated %s', (status, message, outdated) => {
    expect(isClosingRemovalOutdated(new ApiError(status, message))).toBe(outdated);
  });

  it('rn020 an error that is not of the API is not outdated', () => {
    expect(isClosingRemovalOutdated(new Error('x'))).toBe(false);
    expect(isClosingRemovalOutdated(null)).toBe(false);
  });
});
