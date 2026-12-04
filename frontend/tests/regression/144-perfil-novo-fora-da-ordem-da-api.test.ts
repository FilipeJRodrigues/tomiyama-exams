/**
 * Erro: depois do 202 de "Novo perfil", a tela de Requisitos põe o perfil novo no seletor
 * (`withProfile`, `src/api/recentProfiles.ts`) com `localeCompare('pt-BR')` sobre o nome sem
 * acentos. A API ordena de outro jeito (`sorted_profiles` → `name_sort_key` em
 * `backend/src/domain/names.py`: NFKD sem marcas, `casefold` e comparação por ponto de código).
 * Com "Perfil - novo" já na lista, o perfil novo "Perfil (antigo)" aparece depois dele; na
 * próxima leitura da lista (a janela volta ao foco, por exemplo) as opções trocam de lugar,
 * porque a API lista "Perfil (antigo)" primeiro ("(" vem antes de "-" no ponto de código; na
 * colação do ICU, "-" vem antes de "(").
 * Esperado: o perfil novo entra onde a API o listaria, como diz o próprio `withProfile` ("where
 * the API would put it"): o principal primeiro, depois a ordem de `name_sort_key` (§ 6.5,
 * `backend/README.md`, `GET /requirement-profiles`).
 * Issue: #144 (etapa 4b)
 */
import { describe, expect, it } from 'vitest';

import { withProfile } from '../../src/api/recentProfiles';
import { MAIN_PROFILE, type RequirementProfile } from '../../src/api/types';

function profile(id: string, name: string): RequirementProfile {
  return {
    ...MAIN_PROFILE,
    id,
    name,
    is_main: false,
    status: 'COPYING',
    source_profile_id: MAIN_PROFILE.id,
  };
}

describe('perfil novo no seletor, na ordem da API (#144)', () => {
  it('rn017 "Perfil (antigo)" entra antes de "Perfil - novo", como a API lista', () => {
    const list = [{ ...MAIN_PROFILE }, profile('a', 'Perfil - novo')];
    const placed = withProfile(list, profile('b', 'Perfil (antigo)'));
    // A ordem de `sorted_profiles` para esses nomes (conferida com `name_sort_key`).
    expect(placed.map((item) => item.name)).toEqual([
      'Principal',
      'Perfil (antigo)',
      'Perfil - novo',
    ]);
  });

  it('rn017 "_treino" entra depois de "1 treino", como a API lista', () => {
    const list = [{ ...MAIN_PROFILE }, profile('a', '1 treino')];
    const placed = withProfile(list, profile('b', '_treino'));
    expect(placed.map((item) => item.name)).toEqual(['Principal', '1 treino', '_treino']);
  });
});
