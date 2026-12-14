/**
 * Cobertura do qa-frontend no reteste da etapa 4d-2 do #144 (§ 6.7): `refusedField` com mensagens
 * parecidas com as da API (`domain/validation.py`: "Campo obrigatório: {rótulo}" e
 * "{rótulo}: …"). Só o rótulo exato do campo, seguido de dois-pontos, e só num 400, leva o foco ao
 * campo; um rótulo que começa igual ("Nome do perfil", "Situação do exame"), outra caixa, outro
 * status ou o 400 sem mensagem levam a "Salvar" (`undefined`).
 */
import { describe, expect, it } from 'vitest';

import { ApiError, NETWORK_ERROR_STATUS } from '../../../src/api/client';
import { refusedField } from '../../../src/features/events/eventFormModel';

describe('qa: refusedField com mensagens parecidas (#144)', () => {
  it('o rótulo exato de cada campo, num 400', () => {
    const fields: readonly (readonly [string, string])[] = [
      ['Campo obrigatório: Situação', 'status'],
      ['Nome:', 'name'],
      ['Nome: deve ter no máximo 80 caracteres', 'name'],
      ['Data do exame: valor inválido', 'examDate'],
    ];
    for (const [message, expected] of fields) {
      expect(refusedField(new ApiError(400, message)), message).toBe(expected);
    }
  });

  it('rótulos que só começam igual, outra caixa, sem dois-pontos ou outro status: "Salvar"', () => {
    for (const message of [
      'Nome do perfil: máximo de 80 caracteres',
      'Campo obrigatório: Nome do perfil',
      'Campo obrigatório: Nomes',
      'Campo obrigatório: Nome.',
      'campo obrigatório: Nome',
      'nome: valor inválido',
      'NOME: valor inválido',
      'Nome : valor inválido',
      'Nome valor inválido',
      'Situação do exame: valor inválido',
      'Campo obrigatório: Data',
      'Data do exame inválida',
      'Data: data inválida (use AAAA-MM-DD)',
      'Perfil de requisitos: valor inválido',
      'Dados inválidos.',
      'Erro: Nome: valor inválido',
    ]) {
      expect(refusedField(new ApiError(400, message)), message).toBeUndefined();
    }
    for (const status of [NETWORK_ERROR_STATUS, 401, 403, 404, 409, 413, 422, 500, 503]) {
      expect(refusedField(new ApiError(status, 'Nome: valor inválido')), String(status)).toBe(
        undefined,
      );
      expect(
        refusedField(new ApiError(status, 'Campo obrigatório: Data do exame')),
        String(status),
      ).toBeUndefined();
    }
    expect(refusedField('Nome: valor inválido')).toBeUndefined();
    expect(refusedField({ status: 400, message: 'Nome: valor inválido' })).toBeUndefined();
  });

  it('o 400 do perfil continua do perfil, mesmo com o rótulo de outro campo depois', () => {
    expect(refusedField(new ApiError(400, 'Perfil: Nome: valor inválido'))).toBe('profileId');
  });
});
