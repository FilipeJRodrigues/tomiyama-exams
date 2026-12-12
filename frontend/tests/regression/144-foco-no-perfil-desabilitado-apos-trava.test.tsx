/**
 * Erro: em "Editar evento" (§ 6.5), se o examinador pôs o foco no campo "Perfil de requisitos"
 * enquanto o pedido ia e a resposta é o 409 da trava (*"O perfil de requisitos do evento não pode
 * ser alterado depois que o evento tem exames"*, RN016), o campo fica só leitura (`disabled`) com o
 * foco dentro dele, e o foco nunca chega a "Salvar". O efeito de foco do `EventForm` roda logo
 * depois da resposta, quando o foco ainda está no `select` que acabou de ser desabilitado: para o
 * `focusIfLost`, um foco num elemento ainda na página não está perdido, então nada se move. Depois
 * disso, num navegador que aplica a regra de "focus fixup" do HTML, o foco cai no `body` (perdido,
 * e o Tab seguinte vai para trás da janela, como em `144-foco-perdido-outras-recusas-janela-
 * evento.test.tsx`); num que não a aplica, fica num controle desabilitado, que não pode ser usado.
 * Esperado: depois do 409 da trava, o foco vai para "Salvar", como a § 6.5 diz ("o campo só para
 * leitura com o perfil carregado (o foco vai para "Salvar")") e como já acontece quando o foco
 * estava perdido na página: o campo que a própria recusa desabilitou não guarda o foco (§ 6.7:
 * teclado; foco dentro do diálogo aberto, num controle que funciona).
 * Issue: #144 (reteste do qa-frontend da etapa 4d-2)
 */
import { act, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MSG_EVENT_PROFILE_LOCKED } from '../../src/api/queries';
import { createMockDb } from '../../src/mocks/data';
import { createHandlers } from '../../src/mocks/handlers';
import { EVENTS_URL, gate, openEdit, openEvents } from '../features/events/helpers';
import { server, TEST_API_URL } from '../msw-server';

const CHILDREN_NAME = 'Exame infantil/2026';

/**
 * The HTML "focus fixup" rule, which jsdom does not apply: a focused control that becomes
 * disabled loses the focus to the body. Without it (as jsdom is), the focus stays on the disabled
 * control. The expected focus is the same either way.
 */
function emulateFocusFixup(): () => void {
  const observer = new MutationObserver(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !active.hasAttribute('disabled')) return;
    const temp = document.createElement('div');
    temp.tabIndex = -1;
    document.body.append(temp);
    temp.focus();
    temp.remove();
  });
  observer.observe(document.body, {
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  });
  return () => {
    observer.disconnect();
  };
}

/** Where the focus is, in words. */
function focusPlace(dialog: HTMLElement): string {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'perdido na página';
  if (!dialog.contains(active)) return 'atrás da janela';
  if (active.hasAttribute('disabled')) return `num controle desabilitado (${active.tagName})`;
  return active.textContent.trim() === 'Salvar' ? 'Salvar' : `outro (${active.tagName})`;
}

describe('rn016 o 409 da trava com o foco no campo de perfil (§ 6.5, § 6.7, #144)', () => {
  let stopFixup: () => void = () => undefined;

  beforeEach(() => {
    const db = createMockDb({ requirementProfiles: true, openProfileEvent: true });
    server.use(...createHandlers({ baseUrl: TEST_API_URL, db }));
  });

  afterEach(() => {
    stopFixup();
    stopFixup = () => undefined;
  });

  for (const browser of ['com o focus fixup', 'sem o focus fixup'] as const) {
    it(`rn016 o campo fica só leitura e o foco vai para "Salvar" (navegador ${browser})`, async () => {
      if (browser === 'com o focus fixup') stopFixup = emulateFocusFixup();
      const { user } = await openEvents();
      const dialog = await openEdit(user, CHILDREN_NAME);
      const select = within(dialog).getByRole<HTMLSelectElement>('combobox', {
        name: /^Perfil de requisitos/,
      });
      await waitFor(() => {
        expect(Array.from(select.options).map((option) => option.textContent)).toContain(
          'Principal',
        );
      });
      await user.selectOptions(select, 'Principal');

      const held = gate();
      server.use(
        http.put(
          `${EVENTS_URL}/:id`,
          async () => {
            await held.wait;
            return HttpResponse.json({ message: MSG_EVENT_PROFILE_LOCKED }, { status: 409 });
          },
          { once: true },
        ),
      );
      const save = within(dialog).getByRole('button', { name: 'Salvar' });
      await user.click(save);
      await waitFor(() => {
        expect(save).toBeDisabled();
      });
      // While the request goes, the examiner goes back to the profile (a click, a tap).
      act(() => {
        select.focus();
      });
      expect(select).toHaveFocus();

      held.release();
      await within(dialog).findByText(MSG_EVENT_PROFILE_LOCKED);
      await waitFor(() => {
        expect(save).toBeEnabled();
      });
      // The form's effects run after the refusal is on the screen.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(select).toBeDisabled();
      expect(focusPlace(dialog)).toBe('Salvar');
    });
  }
});
