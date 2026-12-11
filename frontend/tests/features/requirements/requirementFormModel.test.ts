/** Client checks and API body of the requirement form (§ 6.5, RN017). */
import { describe, expect, it } from 'vitest';

import { ApiError, networkError } from '../../../src/api/client';
import type { Requirement } from '../../../src/api/types';
import {
  firstInvalidField,
  formValuesOf,
  newFormValues,
  refusedField,
  requirementInputOf,
  validateRequirementForm,
  type RequirementFormValues,
} from '../../../src/features/requirements/requirementFormModel';

const ITEM: Requirement = {
  id: 'r1',
  belt_id: 'b1',
  kind: 'PRACTICE',
  category: 'Naguewaza',
  description: 'Osoto gari',
  expected_answer: null,
  sort_order: 4,
};

const VALID: RequirementFormValues = {
  beltId: 'b1',
  kind: 'THEORY',
  category: 'Vocabulário',
  description: 'Professor',
  expectedAnswer: 'Sensei',
  sortOrder: '',
};

describe('requirement form model', () => {
  it('starts an edit from the item and a new one from the filter', () => {
    expect(formValuesOf(ITEM)).toEqual({
      beltId: 'b1',
      kind: 'PRACTICE',
      category: 'Naguewaza',
      description: 'Osoto gari',
      expectedAnswer: '',
      sortOrder: '4',
    });
    expect(newFormValues('b2', null)).toMatchObject({ beltId: 'b2', kind: '', sortOrder: '' });
    expect(newFormValues('b2', 'THEORY').kind).toBe('THEORY');
  });

  it('trims the texts, sends null for a blank answer and leaves a blank order out', () => {
    expect(
      requirementInputOf({ ...VALID, category: ' Vocabulário ', expectedAnswer: '  ' }),
    ).toEqual({
      belt_id: 'b1',
      kind: 'THEORY',
      category: 'Vocabulário',
      description: 'Professor',
      expected_answer: null,
    });
    expect(requirementInputOf({ ...VALID, sortOrder: ' 0 ' }).sort_order).toBe(0);
    expect(requirementInputOf(formValuesOf(ITEM))).toEqual({
      belt_id: 'b1',
      kind: 'PRACTICE',
      category: 'Naguewaza',
      description: 'Osoto gari',
      expected_answer: null,
      sort_order: 4,
    });
  });

  it('asks for belt, kind, category and description; the order only on an edit', () => {
    const empty = newFormValues('', null);
    expect(validateRequirementForm(empty, { orderRequired: false })).toEqual({
      beltId: 'Escolha a faixa.',
      kind: 'Escolha o tipo.',
      category: 'Informe a categoria.',
      description: 'Informe a descrição.',
    });
    expect(validateRequirementForm(VALID, { orderRequired: false })).toEqual({});
    expect(validateRequirementForm(VALID, { orderRequired: true })).toEqual({
      sortOrder: 'Informe a ordem.',
    });
    expect(firstInvalidField(validateRequirementForm(empty, { orderRequired: true }))).toBe(
      'beltId',
    );
  });

  it('rn015 accepts orders 0 to 9999 and refuses the rest with the range', () => {
    for (const order of ['0', '9999', '0042']) {
      expect(
        validateRequirementForm({ ...VALID, sortOrder: order }, { orderRequired: true }),
      ).toEqual({});
    }
    for (const order of ['10000', '-1', '1.5', '1e3', 'abc', '9'.repeat(40)]) {
      expect(
        validateRequirementForm({ ...VALID, sortOrder: order }, { orderRequired: true }).sortOrder,
      ).toBe('Use um número inteiro de 0 a 9999.');
    }
  });

  it('keeps the limits of the API, counting code points', () => {
    const ok = validateRequirementForm(
      {
        ...VALID,
        category: '🥋'.repeat(60),
        description: 'x'.repeat(2000),
        expectedAnswer: 'y'.repeat(2000),
      },
      { orderRequired: false },
    );
    expect(ok).toEqual({});
    const long = validateRequirementForm(
      {
        ...VALID,
        category: 'c'.repeat(61),
        description: 'x'.repeat(2001),
        expectedAnswer: 'y'.repeat(2001),
      },
      { orderRequired: false },
    );
    expect(long).toEqual({
      category: 'Use no máximo 60 caracteres.',
      description: 'Use no máximo 2000 caracteres.',
      expectedAnswer: 'Use no máximo 2000 caracteres.',
    });
  });
});

describe('the field a refusal of the API is about (the focus after it, § 6.7)', () => {
  const LOCKED =
    'Não é possível trocar a faixa ou o tipo de um requisito com respostas registradas';
  const opened = formValuesOf(ITEM);

  it('a 400 about a field of the form, by its label in the message', () => {
    const cases: [string, string][] = [
      ['Campo obrigatório: Faixa', 'beltId'],
      ['Faixa: faixa não encontrada', 'beltId'],
      ['Tipo: valor inválido', 'kind'],
      ['Campo obrigatório: Categoria', 'category'],
      ['Descrição: máximo de 2000 caracteres', 'description'],
      ['Resposta esperada: máximo de 2000 caracteres', 'expectedAnswer'],
      ['Ordem: deve estar entre 0 e 9999', 'sortOrder'],
      ['Ordem: a faixa já tem um item na ordem 9999; informe a ordem do novo item', 'sortOrder'],
    ];
    for (const [message, field] of cases) {
      expect(refusedField(new ApiError(400, message), opened, opened)).toBe(field);
    }
  });

  it('rn017 the 409 of an item with answers: the belt or the kind that was changed', () => {
    const locked = new ApiError(409, LOCKED);
    expect(refusedField(locked, { ...opened, kind: 'THEORY' }, opened)).toBe('kind');
    expect(refusedField(locked, { ...opened, beltId: 'b2' }, opened)).toBe('beltId');
    // Both changed: the belt, the first of them on the screen.
    expect(refusedField(locked, { ...opened, beltId: 'b2', kind: 'THEORY' }, opened)).toBe(
      'beltId',
    );
    // Neither changed (as the screen has the item): no field, the focus goes to "Salvar".
    expect(refusedField(locked, { ...opened, description: 'Outro' }, opened)).toBeUndefined();
  });

  it('any other refusal is about no field: the focus goes to "Salvar"', () => {
    for (const error of [
      new ApiError(503, 'Sistema ocupado no momento. Tente de novo em instantes.'),
      networkError(),
      new ApiError(404, 'Requisito não encontrado'),
      new ApiError(404, 'Perfil de requisitos não encontrado'),
      new ApiError(403, 'Somente o administrador master altera o perfil principal de requisitos'),
      new ApiError(
        409,
        'O perfil está sendo excluído. Os itens dele não podem mais ser alterados.',
      ),
      new ApiError(400, 'Perfil: o perfil de um requisito não pode ser alterado'),
      // A label of the form in a message of another status is not a field refusal.
      new ApiError(409, 'Ordem: qualquer coisa'),
      new Error('Ordem: fora da API'),
      null,
    ]) {
      expect(refusedField(error, { ...opened, kind: 'THEORY' }, opened)).toBeUndefined();
    }
  });
});
