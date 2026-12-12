"""Closing an event removing the attendances still in progress (RN016, RN020; #211).

The common closing (``PUT /events/{id}`` with ``status`` ``CLOSED``) is still
refused while some exam is in progress (RN008a, RN016, #198). This is the
other way, only on an explicit request (``POST /events/{id}/close``, decision
of 2026-12-02): the examiner sends the exact list of the students whose exam
is in progress, each with the exam's id, as the window showed them, and the
event is closed and those attendances removed together, all or nothing. Each
removal has the effect of RN020 (the exam and every mark of it deleted, with
no history; the student free again, RN005; the counters of the event and the
student adjusted). Decided exams are not touched.

The list must be exactly the exams in progress of the event at the instant of
the write: an exam in progress left out, a student of the list without an
exam in progress in the event, an exam already decided or another exam's id
refuse the request with 409 and nothing is removed nor closed
(``exams_to_remove``). At most ``MAX_REMOVALS_ON_CLOSE`` attendances per
request, so the whole closing fits in one DynamoDB transaction.

Pure rules, without AWS. A module of its own so that ``domain.events`` and
``domain.exams`` (which imports ``domain.events``) need not import each other.
"""

from collections.abc import Iterable, Sequence
from dataclasses import dataclass, replace
from typing import Any

from domain.errors import ConflictError, ValidationError
from domain.events import EventStatus, ExamEvent
from domain.exams import Exam, ExamStatus

# One TransactWriteItems takes at most 100 items: the event's update plus, per
# attendance removed, the exam's delete, the pending removal of its marks and
# the student's update (1 + 3 * 33 = 100).
MAX_REMOVALS_ON_CLOSE = 33

# Longest id accepted in the list: the ids the API creates are UUIDs (36).
MAX_ID_LENGTH = 64

REMOVALS_FIELD = "remove_attendance_of"
_LABEL = "Presenças a remover"

MSG_REMOVALS_REQUIRED = f"Campo obrigatório: {_LABEL}"
MSG_REMOVALS_INVALID = f"{_LABEL}: valor inválido"
MSG_REMOVALS_REPEATED = f"{_LABEL}: aluno repetido"
MSG_TOO_MANY_REMOVALS = (
    f"Não é possível remover mais de {MAX_REMOVALS_ON_CLOSE} presenças ao encerrar o evento."
    " Decida ou remova a presença de alguns alunos primeiro."
)
MSG_EVENT_ALREADY_CLOSED = "O evento já está encerrado."
MSG_IN_PROGRESS_LIST_CHANGED = (
    "A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar."
)


@dataclass(frozen=True)
class AttendanceToRemove:
    """One student of the request, with the id of the exam in progress the examiner saw.

    Attributes:
        student_id: The student (``student_id`` of ``GET /events/{id}/exams``).
        exam_id: The exam in progress (``id`` of the same list).
    """

    student_id: str
    exam_id: str


def _id(entry: dict[str, Any], field: str) -> str:
    """Return a non-empty text id of at most ``MAX_ID_LENGTH`` characters, as sent.

    The id is compared exactly with the stored one, so it is not trimmed; a
    text of spaces only counts as empty.

    Raises:
        ValidationError: If missing, not a text, empty or too long.
    """
    value = entry.get(field)
    if not isinstance(value, str) or not value.strip() or len(value) > MAX_ID_LENGTH:
        raise ValidationError(MSG_REMOVALS_INVALID)
    return value


def parse_removals(payload: dict[str, Any]) -> list[AttendanceToRemove]:
    """Read ``remove_attendance_of``: the students whose attendance is removed, in order.

    Each item is an object with ``student_id`` and ``exam_id``; other fields
    (of the item or of the body) are ignored, as in the rest of the API. An
    empty list is accepted: the event has no exam in progress to remove.

    Raises:
        ValidationError: In this order: the field missing or null; not a
            list; more than ``MAX_REMOVALS_ON_CLOSE`` items (before looking
            at any of them); an item that is not an object, or whose ids are
            missing, not texts, empty or longer than ``MAX_ID_LENGTH``; the
            same student twice.
    """
    value = payload.get(REMOVALS_FIELD)
    if value is None:
        raise ValidationError(MSG_REMOVALS_REQUIRED)
    if not isinstance(value, list):
        raise ValidationError(MSG_REMOVALS_INVALID)
    if len(value) > MAX_REMOVALS_ON_CLOSE:
        raise ValidationError(MSG_TOO_MANY_REMOVALS)
    removals: list[AttendanceToRemove] = []
    for entry in value:
        if not isinstance(entry, dict):
            raise ValidationError(MSG_REMOVALS_INVALID)
        removals.append(
            AttendanceToRemove(student_id=_id(entry, "student_id"), exam_id=_id(entry, "exam_id"))
        )
    if len({removal.student_id for removal in removals}) != len(removals):
        raise ValidationError(MSG_REMOVALS_REPEATED)
    return removals


def ensure_open_to_close(event: ExamEvent) -> None:
    """Allow the closing only of an open event.

    Raises:
        ConflictError: If the event is already closed ("O evento já está encerrado.").
    """
    if not event.is_open:
        raise ConflictError(MSG_EVENT_ALREADY_CLOSED)


def exams_to_remove(exams: Iterable[Exam], requested: Sequence[AttendanceToRemove]) -> list[Exam]:
    """Return the exams in progress to delete, only if they are exactly the requested ones.

    Exact comparison: every exam in progress of the event is in the request,
    with the same ``exam_id``, and every student of the request has that exam
    in progress. Decided exams (``APPROVED``, ``FAILED``) are ignored, so a
    decided student is never in the list and is never touched.

    Args:
        exams: Every exam of the event (strongly consistent query).
        requested: ``parse_removals`` of the request (no repeated student).

    Returns:
        The exams in progress, in the order of the request.

    Raises:
        ConflictError: If the lists differ ("A lista de alunos com exame em
            andamento mudou. Confira de novo antes de encerrar.").
    """
    in_progress = {exam.student_id: exam for exam in exams if exam.status == ExamStatus.IN_PROGRESS}
    chosen: list[Exam] = []
    for item in requested:
        exam = in_progress.get(item.student_id)
        if exam is None or exam.id != item.exam_id:
            raise ConflictError(MSG_IN_PROGRESS_LIST_CHANGED)
        chosen.append(exam)
    if len(chosen) != len(in_progress):
        raise ConflictError(MSG_IN_PROGRESS_LIST_CHANGED)
    return chosen


def closed_event(event: ExamEvent, now_iso: str, *, has_exams: bool) -> ExamEvent:
    """Return the event as the closing leaves it: ``CLOSED``, ``updated_at`` now, the rest kept.

    Args:
        event: The event as read (open).
        now_iso: The new ``updated_at``.
        has_exams: Whether the event still has exams after the removals
            (#144, step 4d-1): the caller computes it from the counters the
            transaction was conditioned on and wrote, not from the read, which
            still counted the removed exams.
    """
    return replace(event, status=EventStatus.CLOSED, updated_at=now_iso, has_exams=has_exams)
