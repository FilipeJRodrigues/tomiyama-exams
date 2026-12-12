"""Exam events (RN016): name, reference date, open/closed status and requirement profile.

Each event chooses the requirement profile (``profile_id``, default: the main
one) whose items make up the sheet of its exams (RN006, RN007). The profile
may change only while the event has no exams (decision of 2026-11-12, #144).
An event stored before the profiles existed has no ``profile_id`` and is read
as an event of the main profile.

An open event is closed only while none of its exams is in progress
(``is_closing``, ``ensure_can_close``; RN008a, RN016, decision of 2026-11-30,
#198): closing used to leave students held by an exam nobody saw on the exam
day (RN005). Reopening, and resending ``CLOSED`` for an event already closed
(renaming an old event), are still accepted.

A closed event blocks the attendance and the marking (RN016), but not the
removal of an attendance (RN020, decision of 2026-12-02, #210): an exam left
in progress in it is decided by the sensei (RN008a) or has its attendance
removed, without reopening the event.

The ``name`` of an edit is optional (``edits_name``; decision of 2026-12-11,
#221): without it, the stored name is kept and is not written, so closing or
reopening from the list does not undo a rename by another examiner.

``has_exams`` tells whether the event has exams, so the form shows the profile
read-only (§ 6.5; #144, step 4d-1). It is read-only and computed by the
repository from the stored ``exam_count``, the very count the lock of the
profile checks; it is never written, and ``create_event`` and ``update_event``
ignore it in the body (like ``created_at``). It only informs: the change of
profile is still checked by the write.
"""

import uuid
from collections.abc import Iterable
from dataclasses import dataclass, replace
from datetime import date
from enum import StrEnum
from typing import Any

from domain import validation
from domain.errors import ConflictError, ValidationError
from domain.requirement_profiles import (
    MAIN_PROFILE_ID,
    ProfileStatus,
    RequirementProfile,
    profile_id_field,
)

MAX_NAME = 80

# Read-only key of ``ExamEvent.to_dict`` (#144, step 4d-1): computed when the
# event is read, left out of every write (``repository.events``).
HAS_EXAMS = "has_exams"

MSG_EVENT_NOT_FOUND = "Evento não encontrado"
MSG_EVENT_HAS_EXAMS = "Evento possui exames registrados"
MSG_EVENT_PROFILE_COPYING = (
    "O perfil ainda está sendo copiado. Aguarde o fim da cópia para usá-lo em um evento."
)
MSG_EVENT_PROFILE_DELETING = "O perfil está sendo excluído e não pode ser usado em um evento."
MSG_EVENT_PROFILE_LOCKED = (
    "O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames"
)
MSG_EVENT_TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
MSG_EVENT_CLOSE_IN_PROGRESS = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de {students} primeiro."
)


class EventStatus(StrEnum):
    """Event status; a closed event blocks attendance and marking (RN016), not removal (RN020)."""

    OPEN = "OPEN"
    CLOSED = "CLOSED"


@dataclass(frozen=True)
class ExamEvent:
    """An exam session; ``exam_date`` is the reference for age and waiting time.

    ``profile_id`` is the requirement profile of the event's exam sheets
    (``main`` unless the event chose another one). ``has_exams`` is whether
    the stored event had exams when it was read (#144, step 4d-1): computed by
    the repository from ``exam_count`` exactly as the lock of the profile
    checks it, never stored. A new event has none.
    """

    id: str
    name: str
    exam_date: date
    status: EventStatus
    created_at: str
    updated_at: str
    profile_id: str = MAIN_PROFILE_ID
    has_exams: bool = False

    @property
    def is_open(self) -> bool:
        """Whether attendance and marking are allowed."""
        return self.status == EventStatus.OPEN

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON-serializable representation (``has_exams`` included: not to be stored)."""
        return {
            "id": self.id,
            "name": self.name,
            "exam_date": self.exam_date.isoformat(),
            "status": self.status.value,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "profile_id": self.profile_id,
            HAS_EXAMS: self.has_exams,
        }


def _status(payload: dict[str, Any], default: EventStatus) -> EventStatus:
    if payload.get("status") is None:
        return default
    return validation.enum_field(payload, "status", "Situação", EventStatus)


def check_profile_usable(profile: RequirementProfile) -> None:
    """Allow an event to choose ``profile``: only a profile whose items are complete.

    Raises:
        ConflictError: If the profile is not ``READY`` (still being copied, or
            being deleted), with the message of its status.
    """
    if profile.status is ProfileStatus.DELETING:
        raise ConflictError(MSG_EVENT_PROFILE_DELETING)
    if profile.status is not ProfileStatus.READY:
        raise ConflictError(MSG_EVENT_PROFILE_COPYING)


def create_event(payload: dict[str, Any], now_iso: str) -> ExamEvent:
    """Build a new event; ``status`` defaults to ``OPEN`` and ``profile_id`` to the main profile.

    Whether the chosen profile exists and is ready is checked by the caller.
    A new event has no exams (``has_exams`` False); ``has_exams``, ``id``,
    ``created_at`` and ``updated_at`` in the body are ignored.

    Raises:
        ValidationError: If a field is invalid.
    """
    return ExamEvent(
        id=str(uuid.uuid4()),
        name=validation.required_str(payload, "name", "Nome", MAX_NAME),
        exam_date=validation.date_field(payload, "exam_date", "Data do exame"),
        status=_status(payload, EventStatus.OPEN),
        created_at=now_iso,
        updated_at=now_iso,
        profile_id=profile_id_field(payload) or MAIN_PROFILE_ID,
    )


def edits_name(payload: dict[str, Any]) -> bool:
    """Whether the body of an edit (``PUT /events/{id}``) sends ``name``: present and not ``null``.

    ``name`` is optional in the edit (RN016, decision of 2026-12-11, #221).
    Missing or ``null``, the stored name is kept and the write leaves the
    ``name`` attribute out (``keep_name`` in ``repository.events``): closing
    or reopening without the name (only the ``status``) keeps a rename by
    another examiner, even one written between the read and the write.
    Any other value is a rename and is validated (blank is still "Campo
    obrigatório: Nome").
    """
    return payload.get("name") is not None


def update_event(existing: ExamEvent, payload: dict[str, Any], now_iso: str) -> ExamEvent:
    """Apply an edit to ``name``, ``status`` (a closed event may be reopened) and ``profile_id``.

    ``name`` missing or ``null`` keeps the current name (``edits_name``;
    #221): the result has the name read, and the caller writes the edit
    without it. ``exam_date`` is immutable after creation; resending the
    current value is allowed because the form always sends every field.
    ``profile_id`` missing or blank keeps the current profile. When the
    result has another ``profile_id`` than ``existing``, the caller checks
    the new profile and that the event has no exams. The fields are checked
    in this order: ``name`` (when sent), ``status``, ``exam_date``,
    ``profile_id``. ``has_exams`` is the one read (``existing``): the body's,
    like ``id`` and ``created_at``, is ignored (#144, step 4d-1).

    Raises:
        ValidationError: If a field is invalid or ``exam_date`` changes.
    """
    name = (
        validation.required_str(payload, "name", "Nome", MAX_NAME)
        if edits_name(payload)
        else existing.name
    )
    status = _status(payload, existing.status)
    raw_date = payload.get("exam_date")
    if raw_date is not None and raw_date != "":
        new_date = validation.parse_date(raw_date, "Data do exame")
        if new_date != existing.exam_date:
            raise ValidationError("A data do evento não pode ser alterada")
    profile_id = profile_id_field(payload) or existing.profile_id
    return replace(existing, name=name, status=status, updated_at=now_iso, profile_id=profile_id)


def is_closing(existing: ExamEvent, updated: ExamEvent) -> bool:
    """Whether the edit takes the event from ``OPEN`` to ``CLOSED`` (RN016).

    Only that passage is checked for exams in progress: an event already
    closed may be renamed, resending ``CLOSED`` (written only while it is
    still closed: one reopened meanwhile is not closed again by that edit),
    and a closed event may be reopened.
    """
    return existing.status == EventStatus.OPEN and updated.status == EventStatus.CLOSED


def ensure_can_close(exams_in_progress: int) -> None:
    """Allow closing an event only without exams in progress (RN008a, RN016; #198).

    Args:
        exams_in_progress: How many exams of the event are still in progress,
            old ones without the student's marker included.

    Raises:
        ConflictError: If some exam is in progress, with how many students
            still need a decision (or their attendance removed).
    """
    if exams_in_progress <= 0:
        return
    students = "1 aluno" if exams_in_progress == 1 else f"{exams_in_progress} alunos"
    raise ConflictError(MSG_EVENT_CLOSE_IN_PROGRESS.format(students=students))


def sort_events(events: Iterable[ExamEvent]) -> list[ExamEvent]:
    """Return events from the most recent to the oldest (§ 6.5).

    Ties on ``exam_date`` are broken by creation (newest first), then by id,
    so the order is stable.
    """
    return sorted(events, key=lambda ev: (ev.exam_date, ev.created_at, ev.id), reverse=True)
