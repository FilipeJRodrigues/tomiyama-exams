"""Student exams: attendance confirmation (RN005).

An exam is born when an examiner confirms the student's attendance at an open
event. The target belt and the exam kind are computed on the event date and
stored, so later belt edits do not change an exam in progress. The student's
graduation at that moment (belt, belt date, stripes) is stored too, so the
sensei's decision (RN008, RN009) can tell whether it changed since then.

The exam sheet (RN006, RN007) holds the items of the target belt in one
requirement profile only (``sheet_profile_id``): the profile of the exam's event.

One exam in progress per student (RN005): the student carries a marker with
the id of that exam and, since #198, the id of its event
(``InProgressMarker``). The attendance refused because of it names that event
(``in_progress_elsewhere_message``), and the student list shows it
(``in_progress_view``), so the exam-day screen knows the student is held.

An attendance confirmed by mistake is removed (RN020, decision of
2026-11-30, #199): any examiner, only while the exam is in progress
(``ensure_can_remove``), in an open or a closed event (decision of
2026-12-02, #210: an exam left in progress in a closed event is cleared
without reopening it). The exam and every mark of it are deleted, with no
history, and the student is free again, as before the attendance
(``repository.exams.remove_exam``). Only the removal is allowed in a closed
event: the attendance and the marking are still refused there (RN016).
"""

import uuid
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date
from enum import StrEnum
from typing import Any

from domain import dates
from domain.belts import Belt
from domain.eligibility import ExamKind, evaluate
from domain.errors import ConflictError, ValidationError
from domain.events import MSG_EVENT_NOT_FOUND as MSG_EVENT_NOT_FOUND
from domain.events import ExamEvent
from domain.students import MSG_STUDENT_CHANGED as MSG_STUDENT_CHANGED
from domain.students import MSG_STUDENT_NOT_FOUND as MSG_STUDENT_NOT_FOUND
from domain.students import Student

MSG_ALREADY_CONFIRMED = "Presença já confirmada neste evento"
# Without the event: the decision refused by another exam's marker (data from
# before the marker existed), and the attendance when the marker points to an
# exam or event that no longer exists (RN005).
MSG_IN_PROGRESS_ELSEWHERE = "O aluno já tem um exame em andamento em outro evento."
# The attendance refused by the marker, naming the event of the exam that
# holds the student (RN005, decision of 2026-11-30, #198).
MSG_IN_PROGRESS_AT_EVENT = (
    "O aluno já tem um exame em andamento no evento {name} ({date})."
    " Decida esse exame ou remova a presença primeiro."
)
MSG_EXAM_NOT_FOUND = "Exame não encontrado"
MSG_EVENT_CLOSED = "Evento encerrado"
MSG_STUDENT_INACTIVE = "Aluno inativo não pode fazer exame"
MSG_TRY_AGAIN = "Outra confirmação está em andamento. Tente de novo."
MSG_EXAM_DECIDED = "Exame já decidido"
# The removal of an attendance kept conflicting with other writes on the exam,
# the event or the student (RN020); the same text as the decision's.
MSG_REMOVAL_TRY_AGAIN = "Outra alteração deste exame está em andamento. Tente de novo."


class ExamStatus(StrEnum):
    """Exam status: in progress until the sensei decides (RN007)."""

    IN_PROGRESS = "IN_PROGRESS"
    APPROVED = "APPROVED"
    FAILED = "FAILED"


@dataclass(frozen=True)
class Graduation:
    """A student's belt, belt date and stripes at some moment."""

    belt_id: str
    belt_since: date
    stripes: int

    @classmethod
    def of(cls, student: Student) -> "Graduation":
        """Return the student's current graduation."""
        return cls(student.current_belt_id, student.current_belt_since, student.stripes)


@dataclass(frozen=True)
class Exam:
    """A student's exam in an event; unique per (event, student).

    ``source`` is the student's graduation when the attendance was confirmed.
    It is None only for exams confirmed before it was stored.
    """

    id: str
    event_id: str
    student_id: str
    target_belt_id: str
    kind: ExamKind
    status: ExamStatus
    decided_by_id: str | None
    decided_at: str | None
    notes: str | None
    created_by: str
    created_at: str
    source: Graduation | None = None

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON-serializable representation."""
        source = self.source
        return {
            "id": self.id,
            "event_id": self.event_id,
            "student_id": self.student_id,
            "target_belt_id": self.target_belt_id,
            "kind": self.kind.value,
            "status": self.status.value,
            "decided_by_id": self.decided_by_id,
            "decided_at": self.decided_at,
            "notes": self.notes,
            "created_by": self.created_by,
            "created_at": self.created_at,
            "source_belt_id": source.belt_id if source else None,
            "source_belt_since": source.belt_since.isoformat() if source else None,
            "source_stripes": source.stripes if source else None,
        }


@dataclass(frozen=True)
class InProgressMarker:
    """The student's exam in progress (RN005): one at a time.

    ``event_id`` is None for markers written before #198, which kept only the
    exam's id; the event is then found among the student's exams.
    """

    exam_id: str
    event_id: str | None = None


def count_in_progress(exams: Iterable[Exam]) -> int:
    """Return how many of the exams are still in progress (waiting for the sensei)."""
    return sum(1 for exam in exams if exam.status == ExamStatus.IN_PROGRESS)


def in_progress_elsewhere_message(holding: ExamEvent | None) -> str:
    """Return the message of an attendance refused by another exam in progress (RN005).

    Names the event of the exam that holds the student, with its date as
    ``dd/mm/aaaa`` (decision of 2026-11-30, #198). Without the event (the
    marker points to an exam or an event that no longer exists), the message
    without it.
    """
    if holding is None:
        return MSG_IN_PROGRESS_ELSEWHERE
    return MSG_IN_PROGRESS_AT_EVENT.format(
        name=holding.name, date=dates.format_br(holding.exam_date)
    )


def in_progress_view(
    marker: InProgressMarker | None, holding: ExamEvent | None
) -> dict[str, Any] | None:
    """Return the ``exam_in_progress`` field of a student in ``GET /students`` (RN005, #198).

    None without an exam in progress. Otherwise the exam and its event, in any
    event (open, closed or the one on the screen, which tells them apart by
    ``event_id``). When the event could not be found (a marker from before
    #198 whose exam is missing, or an event that no longer exists), only
    ``exam_id`` is filled and the event's fields, ``event_id`` included, come
    as None: the student is still held, and no id that leads to no event is
    sent (the refused attendance also leaves the event out).

    Args:
        marker: The student's marker, with ``event_id`` already resolved for
            the markers written before #198 when possible.
        holding: The event of ``marker.event_id``, or None if it was not found.
    """
    if marker is None:
        return None
    return {
        "exam_id": marker.exam_id,
        "event_id": holding.id if holding else None,
        "event_name": holding.name if holding else None,
        "event_date": holding.exam_date.isoformat() if holding else None,
    }


def ensure_can_remove(exam: Exam, event: ExamEvent) -> None:
    """Allow removing the attendance (RN020): only an exam in progress, in any event.

    Any examiner may remove it, as any examiner confirms it (RN005); the
    route checks the group. Marks already made do not block the removal:
    they are deleted with the exam. The event may be open or closed
    (decision of 2026-12-02, #210): ``event`` is the exam's event, read by
    the route for its 404, and its status does not matter. So an exam left
    in progress in an event closed before #198 is cleared without reopening
    the event; only the removal is allowed there, the attendance and the
    marking still answer 400 "Evento encerrado" (RN016).

    Raises:
        ConflictError: If the exam is decided (RN010): "Exame já decidido",
            in an open or a closed event.
    """
    if exam.status != ExamStatus.IN_PROGRESS:
        raise ConflictError(MSG_EXAM_DECIDED)


def sheet_profile_id(event: ExamEvent) -> str:
    """Return the requirement profile whose items make up the sheet of the event's exams.

    The sheet, its score (RN006, RN007) and the items that may be marked or
    unmarked are the target belt's items in this profile only; the copies of
    the same belt in other profiles are left out.

    It is the profile the event chose (``main`` by default, and for events
    stored before the profiles existed). The event's profile never changes
    once the event has exams (``repository.events.change_event_profile``), so
    every exam keeps one sheet from the attendance to the decision.
    """
    return event.profile_id


def confirm_attendance(
    event: ExamEvent,
    student: Student,
    belts: Iterable[Belt],
    confirmed_by: str,
    now_iso: str,
) -> Exam:
    """Build the exam created by an attendance confirmation (RN005).

    Eligibility (RN001–RN004) is evaluated on the event date, never on today.

    Args:
        event: Event where attendance is confirmed.
        student: Student attending.
        belts: Every belt.
        confirmed_by: Id of the examiner confirming the attendance.
        now_iso: Current UTC timestamp.

    Returns:
        The new exam, in progress, with target belt and kind computed and the
        student's current graduation as its source.

    Raises:
        ValidationError: If the event is closed (RN016), the student is inactive
            or not eligible (the message carries the blocking reasons).
    """
    if not event.is_open:
        raise ValidationError(MSG_EVENT_CLOSED)
    if not student.active:
        raise ValidationError(MSG_STUDENT_INACTIVE)
    result = evaluate(student, belts, event.exam_date)
    if not result.eligible or result.target_belt is None or result.kind is None:
        raise ValidationError("; ".join(result.reasons))
    return Exam(
        id=str(uuid.uuid4()),
        event_id=event.id,
        student_id=student.id,
        target_belt_id=result.target_belt.id,
        kind=result.kind,
        status=ExamStatus.IN_PROGRESS,
        decided_by_id=None,
        decided_at=None,
        notes=None,
        created_by=confirmed_by,
        created_at=now_iso,
        source=Graduation.of(student),
    )
