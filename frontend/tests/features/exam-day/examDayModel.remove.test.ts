/**
 * Exam day model (§ 6.3) for the removal of an attendance confirmed by mistake (RN020, #199):
 * where "Remover presença" shows (open or closed event, #210), the ids of the exam the screen
 * knows, the question of the confirmation (its last sentence in a closed event) and the exams
 * this session saw go away, which never come back (neither from a stale reload nor from the 201
 * kept by `mergeCreatedExams`).
 */
import { describe, expect, it } from 'vitest';

import type { ExamInProgress, ExamView, StudentView } from '../../../src/api/types';
import {
  buildRoster,
  canRemoveAttendance,
  countByFilter,
  knownExamIds,
  removeAttendanceQuestion,
  rosterAction,
  visibleExams,
} from '../../../src/features/exam-day/examDayModel';

const HERE = 'evento-da-tela';
const OTHER = 'outro-evento';

function marker(examId: string, eventId: string): ExamInProgress {
  return {
    exam_id: examId,
    event_id: eventId,
    event_name: 'Exame março/2026',
    event_date: '2026-03-01',
  };
}

function student(id: string, examInProgress: ExamInProgress | null = null): StudentView {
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
      eligible: true,
      kind: 'BELT',
      target_belt_id: 'alvo',
      target_belt_name: 'Cinza/Azul',
      reasons: [],
    },
    exam_in_progress: examInProgress,
  };
}

function exam(
  studentId: string,
  status: ExamView['status'] = 'IN_PROGRESS',
  id = `exame-${studentId}`,
): ExamView {
  return {
    id,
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

describe('exam day model, removal of an attendance (§ 6.3, RN020, #199)', () => {
  const roster = buildRoster(
    [
      student('livre'),
      student('em-andamento', marker('exame-em-andamento', HERE)),
      student('sem-lista', marker('exame-sem-lista', HERE)),
      student('aprovado'),
      student('reprovado'),
      student('preso', marker('exame-preso', OTHER)),
    ],
    [exam('em-andamento'), exam('aprovado', 'APPROVED'), exam('reprovado', 'FAILED')],
    HERE,
  );
  const entry = (id: string) => roster.find((item) => item.student.id === id)!;

  it('rn020 "Remover presença" for a present student whose exam is in progress', () => {
    expect(canRemoveAttendance(entry('em-andamento'))).toBe(true);
    // The exams list does not bring the exam yet: `exam_in_progress` here says it is in progress.
    expect(canRemoveAttendance(entry('sem-lista'))).toBe(true);
  });

  it('rn020 never for a decided exam, a student held elsewhere or one without exam', () => {
    expect(canRemoveAttendance(entry('aprovado'))).toBe(false);
    expect(canRemoveAttendance(entry('reprovado'))).toBe(false);
    expect(canRemoveAttendance(entry('preso'))).toBe(false);
    expect(canRemoveAttendance(entry('livre'))).toBe(false);
  });

  describe('closed event (#210, decision of 2026-12-02)', () => {
    it('rn020 "Remover presença" also in a closed event, without reopening it, while "Abrir exame" stays', () => {
      expect(canRemoveAttendance(entry('em-andamento'))).toBe(true);
      expect(canRemoveAttendance(entry('sem-lista'))).toBe(true);
      expect(rosterAction(entry('em-andamento'), closed)).toBe('open');
      expect(rosterAction(entry('sem-lista'), closed)).toBe('open');
    });

    it('rn016 still no "Confirmar presença" in a closed event, also after the removal', () => {
      expect(rosterAction(entry('livre'), closed)).toBe('none');
      // After the removal the student is free, as before the attendance: no action here.
      const removed = new Set(['exame-em-andamento']);
      const after = buildRoster(
        [student('em-andamento', marker('exame-em-andamento', HERE))],
        visibleExams([exam('em-andamento')], [], removed),
        HERE,
        removed,
      )[0]!;
      expect(after).toMatchObject({ present: false, heldElsewhere: null });
      expect(canRemoveAttendance(after)).toBe(false);
      expect(rosterAction(after, closed)).toBe('none');
      expect(rosterAction(after, open)).toBe('confirm');
    });

    it('rn020 never for a decided exam or a student held elsewhere in a closed event', () => {
      expect(canRemoveAttendance(entry('aprovado'))).toBe(false);
      expect(canRemoveAttendance(entry('reprovado'))).toBe(false);
      expect(canRemoveAttendance(entry('preso'))).toBe(false);
      expect(rosterAction(entry('preso'), closed)).toBe('openElsewhere');
    });
  });

  it('rn020 the ids the screen knows: the exam of the list and the exam_in_progress of this event', () => {
    expect(knownExamIds(entry('em-andamento'), HERE)).toEqual(['exame-em-andamento']);
    expect(knownExamIds(entry('sem-lista'), HERE)).toEqual(['exame-sem-lista']);
    expect(knownExamIds(entry('aprovado'), HERE)).toEqual(['exame-aprovado']);
    // The exam of another event is not this event's.
    expect(knownExamIds(entry('preso'), HERE)).toEqual([]);
    // A stale list with an older exam and a marker of a newer one: both.
    const both = buildRoster(
      [student('dois', marker('exame-novo', HERE))],
      [exam('dois', 'IN_PROGRESS', 'exame-antigo')],
      HERE,
    )[0]!;
    expect(knownExamIds(both, HERE)).toEqual(['exame-antigo', 'exame-novo']);
  });

  it('rn020 the question with 0, 1 and N marks, and without the number when the read failed', () => {
    expect(removeAttendanceQuestion('Ana Souza', 0, 'OPEN')).toBe(
      'Remover a presença de Ana Souza? O exame será apagado. O aluno volta a poder ter a presença confirmada.',
    );
    expect(removeAttendanceQuestion('Ana Souza', 1, 'OPEN')).toBe(
      'Remover a presença de Ana Souza? O exame e 1 marcação serão apagados. O aluno volta a poder ter a presença confirmada.',
    );
    expect(removeAttendanceQuestion('Ana Souza', 5, 'OPEN')).toBe(
      'Remover a presença de Ana Souza? O exame e as 5 marcações serão apagados. O aluno volta a poder ter a presença confirmada.',
    );
    expect(removeAttendanceQuestion('Ana Souza', null, 'OPEN')).toBe(
      'Remover a presença de Ana Souza? O exame e as marcações feitas serão apagados. O aluno volta a poder ter a presença confirmada.',
    );
  });

  it('rn020 in a closed event the last sentence says the student is free for another event (#210)', () => {
    expect(removeAttendanceQuestion('Ana Souza', 0, 'CLOSED')).toBe(
      'Remover a presença de Ana Souza? O exame será apagado. O aluno fica livre para ter a presença confirmada em outro evento.',
    );
    expect(removeAttendanceQuestion('Ana Souza', 1, 'CLOSED')).toBe(
      'Remover a presença de Ana Souza? O exame e 1 marcação serão apagados. O aluno fica livre para ter a presença confirmada em outro evento.',
    );
    expect(removeAttendanceQuestion('Ana Souza', 5, 'CLOSED')).toBe(
      'Remover a presença de Ana Souza? O exame e as 5 marcações serão apagados. O aluno fica livre para ter a presença confirmada em outro evento.',
    );
    expect(removeAttendanceQuestion('Ana Souza', null, 'CLOSED')).toBe(
      'Remover a presença de Ana Souza? O exame e as marcações feitas serão apagados. O aluno fica livre para ter a presença confirmada em outro evento.',
    );
  });

  describe('exams this session saw go away', () => {
    const removed = new Set(['exame-a']);

    it('rn020 a stale reload that still brings the removed exam, and its exam_in_progress: the student is free', () => {
      const students = [student('a', marker('exame-a', HERE))];
      const shown = buildRoster(
        students,
        visibleExams([exam('a', 'IN_PROGRESS', 'exame-a')], [], removed),
        HERE,
        removed,
      );
      expect(shown[0]).toMatchObject({ exam: undefined, present: false, heldElsewhere: null });
      expect(rosterAction(shown[0]!, open)).toBe('confirm');
      expect(countByFilter(shown)).toMatchObject({ eligible: 1, present: 0 });
    });

    it('rn020 the 201 kept by mergeCreatedExams does not bring the removed exam back', () => {
      const created = [exam('a', 'IN_PROGRESS', 'exame-a')];
      expect(visibleExams([], created, removed)).toEqual([]);
    });

    it('rn020 an exam_in_progress of another event that names the removed exam holds nobody', () => {
      const shown = buildRoster([student('a', marker('exame-a', OTHER))], [], HERE, removed);
      expect(shown[0]).toMatchObject({ present: false, heldElsewhere: null });
    });

    it('rn020 confirmed again after the removal: the new exam shows, also over a stale reload', () => {
      const fresh = exam('a', 'IN_PROGRESS', 'exame-a2');
      // The reload still brings the removed exam; the 201 of the new attendance is kept.
      const exams = visibleExams([exam('a', 'IN_PROGRESS', 'exame-a')], [fresh], removed);
      expect(exams).toEqual([fresh]);
      const shown = buildRoster([student('a', marker('exame-a2', HERE))], exams, HERE, removed);
      expect(shown[0]).toMatchObject({ exam: fresh, present: true });
    });

    it('keeps every other exam, from the reload and from the 201', () => {
      const other = exam('b');
      const created = exam('c');
      expect(visibleExams([other], [created], removed)).toEqual([other, created]);
    });
  });
});
