/**
 * Exam day model (§ 6.3) with `exam_in_progress` of `GET /students` (#198): a student held by an
 * exam in progress in another event is blocked here and opens that exam; the exam of this event
 * comes first; an exam in progress in this event that the exams list does not bring yet counts
 * as present.
 */
import { describe, expect, it } from 'vitest';

import type { ExamInProgress, ExamView, StudentView } from '../../../src/api/types';
import {
  buildRoster,
  countByFilter,
  heldElsewhereLabel,
  heldEvent,
  matchesFilter,
  rosterAction,
} from '../../../src/features/exam-day/examDayModel';

const HERE = 'evento-da-tela';

function held(eventId: string | null): ExamInProgress {
  return eventId === null
    ? { exam_id: 'exame-x', event_id: null, event_name: null, event_date: null }
    : {
        exam_id: 'exame-x',
        event_id: eventId,
        event_name: 'Exame março/2026',
        event_date: '2026-03-01',
      };
}

function student(
  id: string,
  eligible: boolean,
  examInProgress: ExamInProgress | null | undefined,
): StudentView {
  return {
    id,
    owner_id: 'dono',
    full_name: `Aluno ${id}`,
    birth_date: '2015-01-01',
    current_belt_id: 'faixa',
    current_belt_since: '2025-01-01',
    stripes: 0,
    federation_id: null,
    active: true,
    created_at: '2026-10-01T12:00:00+00:00',
    updated_at: null,
    current_belt_name: 'Cinza',
    age: 11,
    eligibility: {
      eligible,
      kind: 'BELT',
      target_belt_id: 'alvo',
      target_belt_name: 'Cinza/Azul',
      reasons: eligible ? [] : ['Motivo'],
    },
    exam_in_progress: examInProgress,
  };
}

function exam(studentId: string, status: ExamView['status'] = 'IN_PROGRESS'): ExamView {
  return {
    id: `exame-${studentId}`,
    event_id: HERE,
    student_id: studentId,
    target_belt_id: 'alvo',
    kind: 'BELT',
    status,
    decided_by_id: null,
    decided_at: null,
    notes: null,
    created_by: 'examinador',
    created_at: '2026-11-21T12:00:00+00:00',
    source_belt_id: null,
    source_belt_since: null,
    source_stripes: null,
    student_name: null,
  };
}

const open = { status: 'OPEN' } as const;
const closed = { status: 'CLOSED' } as const;

describe('exam day model, exam in progress elsewhere (§ 6.3, RN005, #198)', () => {
  const roster = buildRoster(
    [
      student('livre', true, null),
      student('preso', true, held('outro-evento')),
      student('sem-evento', true, held(null)),
      student('preso-bloqueado', false, held('outro-evento')),
      student('aqui-sem-lista', true, held(HERE)),
      student('aqui-com-exame', true, held('outro-evento')),
      student('sem-campo', true, undefined),
    ],
    [exam('aqui-com-exame', 'APPROVED')],
    HERE,
  );
  const entry = (id: string) => roster.find((item) => item.student.id === id)!;

  it('rn005 a student held in another event is held elsewhere and not present', () => {
    expect(entry('preso')).toMatchObject({ present: false, heldElsewhere: held('outro-evento') });
    expect(entry('sem-evento').heldElsewhere).toEqual(held(null));
    expect(entry('livre')).toMatchObject({ present: false, heldElsewhere: null });
    expect(entry('sem-campo')).toMatchObject({ present: false, heldElsewhere: null });
  });

  it('rn005 the exam of this event comes first: present, not held elsewhere', () => {
    expect(entry('aqui-com-exame')).toMatchObject({ present: true, heldElsewhere: null });
    expect(rosterAction(entry('aqui-com-exame'), open)).toBe('open');
  });

  it('rn005 an exam in progress in this event that the list does not bring yet is present', () => {
    expect(entry('aqui-sem-lista')).toMatchObject({
      exam: undefined,
      present: true,
      heldElsewhere: null,
    });
    expect(rosterAction(entry('aqui-sem-lista'), open)).toBe('open');
    expect(rosterAction(entry('aqui-sem-lista'), closed)).toBe('open');
    expect(matchesFilter(entry('aqui-sem-lista'), 'present')).toBe(true);
  });

  it('rn005 never "Confirmar presença" with an exam in progress; "Abrir exame" of the other event, open or closed', () => {
    expect(rosterAction(entry('livre'), open)).toBe('confirm');
    for (const event of [open, closed]) {
      expect(rosterAction(entry('preso'), event)).toBe('openElsewhere');
      expect(rosterAction(entry('preso-bloqueado'), event)).toBe('openElsewhere');
      expect(rosterAction(entry('sem-evento'), event)).toBe('none');
    }
    expect(
      roster
        .filter((item) => item.student.exam_in_progress)
        .map((item) => rosterAction(item, open)),
    ).not.toContain('confirm');
  });

  it('rn005 held elsewhere counts in Bloqueados, not in Elegíveis', () => {
    expect(countByFilter(roster)).toEqual({ all: 7, eligible: 4, blocked: 3, present: 2 });
    const blocked = roster.filter((item) => matchesFilter(item, 'blocked'));
    expect(blocked.map((item) => item.student.id)).toEqual([
      'preso',
      'sem-evento',
      'preso-bloqueado',
    ]);
  });

  it('writes the line with the event and its date, or "outro evento" without it', () => {
    expect(heldElsewhereLabel(held('outro-evento'))).toBe(
      'Exame em andamento em Exame março/2026 (01/03/2026)',
    );
    expect(heldElsewhereLabel(held(null))).toBe('Exame em andamento em outro evento');
    expect(heldEvent(held('outro-evento'))).toEqual({
      id: 'outro-evento',
      name: 'Exame março/2026',
      date: '2026-03-01',
    });
    expect(heldEvent(held(null))).toBeNull();
  });
});
