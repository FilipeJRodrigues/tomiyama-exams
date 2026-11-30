"""Student routes.

Guardians see and edit only their own students; examiners see all (RN013).

- ``GET /students``: list (examiners: all; guardians: own). Filters ``active``,
  ``belt_id`` and ``reference_date`` (date for the eligibility; default today).
  Each student also carries ``exam_in_progress`` (RN005, #198): its exam in
  progress and that exam's event, or null.
- ``POST /students``: register a student owned by the caller.
- ``GET /students/{id}``: detail with eligibility.
- ``PUT /students/{id}``: edit (graduation lock after the first exam, RN013,
  and while an exam is in progress, RN005).
- ``DELETE /students/{id}``: delete a student without exams (RN018).
- ``GET /students/{id}/exams``: the student's exam history, examiners only
  (RN018); kept apart from the detail so the edit form never pays for it.
- ``GET /students/{id}/exam-notices``: the exam notices of the guardian's
  student, one per open event where the student is eligible (RN019).
"""

import logging
from datetime import date
from typing import Any

from domain import dates, eligibility
from domain import exams as exam_rules
from domain import history as history_rules
from domain import notices as notice_rules
from domain import students as student_rules
from domain.belts import Belt
from domain.errors import NotFoundError, ValidationError
from domain.events import ExamEvent
from domain.exams import InProgressMarker
from domain.names import name_sort_key
from domain.students import MSG_STUDENT_NOT_FOUND, Student
from domain.validation import parse_date
from handlers.http import (
    Event,
    Response,
    api_handler,
    current_user,
    json_body,
    json_response,
    no_content,
    path_param,
    query_param,
    require_examiner,
)
from repository import belts as belt_repo
from repository import events as event_repo
from repository import exams as exam_repo
from repository import students as student_repo

logger = logging.getLogger(__name__)


def _student_view(student: Student, belts: list[Belt], reference: date) -> dict[str, Any]:
    """Return the student with the computed fields shown on the screens."""
    current = next((belt for belt in belts if belt.id == student.current_belt_id), None)
    return {
        **student.to_dict(),
        "current_belt_name": current.name if current else None,
        "age": dates.full_years(student.birth_date, reference),
        "eligibility": eligibility.evaluate(student, belts, reference).to_dict(),
    }


def _reference_date(event: Event) -> date:
    raw = query_param(event, "reference_date")
    return parse_date(raw, "Data de referência") if raw else dates.today()


def _active_filter(event: Event) -> bool | None:
    raw = query_param(event, "active")
    if raw is None:
        return None
    if raw not in ("true", "false"):
        raise ValidationError("Filtro ativo: use true ou false")
    return raw == "true"


def _holding_events(
    markers: dict[str, InProgressMarker],
) -> tuple[dict[str, InProgressMarker], dict[str, ExamEvent]]:
    """Resolve the students' markers and read their events, for ``exam_in_progress`` (#198).

    A marker written since #198 carries its event: no read. One written
    before carries only the exam's id, and costs one query on ``by_student``
    for that student (``exam_repo.resolve_marker``); only those old markers
    are read one by one. The events of every marker come from one
    ``BatchGetItem`` per 100 events (eventually consistent: names and dates
    only, never a status code), so the exam-day list does not grow with the
    number of students.

    Returns:
        The markers by student id, resolved, and the events found by id.
    """
    resolved = {
        student_id: exam_repo.resolve_marker(student_id, marker)
        for student_id, marker in markers.items()
    }
    event_ids = {marker.event_id for marker in resolved.values() if marker.event_id}
    return resolved, event_repo.get_events(event_ids) if event_ids else {}


@api_handler
def list_students(event: Event, context: Any) -> Response:
    """List the students visible to the caller, sorted by name, with their exam in progress."""
    user = current_user(event)
    reference = _reference_date(event)
    active = _active_filter(event)
    belt_id = query_param(event, "belt_id")

    listed = student_repo.list_with_markers(None if user.is_examiner else user.sub)
    if active is not None:
        listed = [(student, marker) for student, marker in listed if student.active == active]
    if belt_id:
        listed = [
            (student, marker) for student, marker in listed if student.current_belt_id == belt_id
        ]
    listed.sort(key=lambda pair: name_sort_key(pair[0].full_name, pair[0].id))

    belts = belt_repo.list_belts()
    markers, events_by_id = _holding_events(
        {student.id: marker for student, marker in listed if marker is not None}
    )
    views = []
    for student, _ in listed:
        marker = markers.get(student.id)
        holding = events_by_id.get(marker.event_id) if marker and marker.event_id else None
        views.append(
            {
                **_student_view(student, belts, reference),
                "exam_in_progress": exam_rules.in_progress_view(marker, holding),
            }
        )
    return json_response(200, views)


@api_handler
def create_student(event: Event, context: Any) -> Response:
    """Register a student; the owner is always the caller from the token."""
    user = current_user(event)
    belts = belt_repo.list_belts()
    student = student_rules.create_student(
        json_body(event),
        owner=user,
        belts_by_id={belt.id: belt for belt in belts},
        today=dates.today(),
        now_iso=dates.utc_now_iso(),
    )
    student_repo.create_student(student)
    logger.info("Student %s created by %s", student.id, user.sub)
    return json_response(201, _student_view(student, belts, dates.today()))


@api_handler
def get_student(event: Event, context: Any) -> Response:
    """Return a student visible to the caller."""
    user = current_user(event)
    student = student_rules.ensure_can_access(
        student_repo.get_student(path_param(event, "id", not_found=MSG_STUDENT_NOT_FOUND)), user
    )
    return json_response(
        200, _student_view(student, belt_repo.list_belts(), _reference_date(event))
    )


@api_handler
def update_student(event: Event, context: Any) -> Response:
    """Edit a student visible to the caller."""
    user = current_user(event)
    existing = student_rules.ensure_can_access(
        student_repo.get_student(path_param(event, "id", not_found=MSG_STUDENT_NOT_FOUND)), user
    )
    payload = json_body(event)
    belts = belt_repo.list_belts()
    updated = student_rules.update_student(
        existing,
        payload,
        user,
        belts_by_id={belt.id: belt for belt in belts},
        has_exams=exam_repo.student_has_exams(existing.id),
        today=dates.today(),
        now_iso=dates.utc_now_iso(),
        exam_in_progress=student_repo.has_exam_in_progress(existing.id),
    )
    # The checks above answer the common case; under concurrency the
    # conditional write is what keeps the locks (RN005, RN013). An edit that
    # keeps the graduation does not write it, so an approval between the read
    # and the write stays (RN009); the answer is the student as stored. An
    # edit that changes it is written only over the graduation read
    # (optimistic lock), so it never reverts an approval either.
    graduation_changed = student_rules.graduation_changed(existing, updated)
    stored = student_repo.save_student(
        updated,
        require_no_exams=student_rules.needs_graduation_lock(existing, updated, user),
        require_no_exam_in_progress=graduation_changed,
        write_graduation=graduation_changed,
        expected_graduation=existing,
    )
    logger.info("Student %s updated by %s", stored.id, user.sub)
    return json_response(200, _student_view(stored, belts, dates.today()))


@api_handler
def delete_student(event: Event, context: Any) -> Response:
    """Delete a student without exams; exams are never deleted in cascade."""
    user = current_user(event)
    student = student_rules.ensure_can_access(
        student_repo.get_student(path_param(event, "id", not_found=MSG_STUDENT_NOT_FOUND)), user
    )
    # Quick answer for exams already visible; the conditional delete on
    # ``exam_count`` is what guarantees RN018 under concurrency.
    student_rules.ensure_can_delete(exam_repo.student_has_exams(student.id))
    student_repo.delete_student(student.id)
    logger.info("Student %s deleted by %s", student.id, user.sub)
    return no_content()


@api_handler
def list_student_exams(event: Event, context: Any) -> Response:
    """Return the student's exams, newest first; examiners only (RN018).

    The permission comes before any read, so a guardian learns nothing, not
    even whether the student exists. The student is read by key and strongly
    consistent (it decides the 404); the exams come from the ``by_student``
    index, and the event and belt names from eventually consistent reads that
    never decide the status code.
    """
    require_examiner(current_user(event))
    student = student_repo.get_student(path_param(event, "id", not_found=MSG_STUDENT_NOT_FOUND))
    if student is None:
        raise NotFoundError(MSG_STUDENT_NOT_FOUND)
    exams = exam_repo.list_by_student(student.id)
    if not exams:
        return json_response(200, [])
    events_by_id = event_repo.get_events(exam.event_id for exam in exams)
    belts_by_id = {belt.id: belt for belt in belt_repo.list_belts()}
    return json_response(200, history_rules.student_history(exams, events_by_id, belts_by_id))


@api_handler
def list_student_exam_notices(event: Event, context: Any) -> Response:
    """Return the exam notices of one of the guardian's students (RN019).

    Read-only. The permission comes before any read: an examiner gets 403 (the
    notice is the guardian's view), and a student of someone else is a 404, as
    in ``GET /students/{id}`` (RN013). The student is read by key and strongly
    consistent (it decides the 404). The events (a scan of the small
    ``Events`` table; only the open ones count), the student's exams (the
    ``by_student`` index) and the belts are eventually consistent: they never
    decide the status code. An inactive student reads nothing else, and no
    open event stops before the exams and the belts.
    """
    user = current_user(event)
    notice_rules.ensure_guardian(user)
    student = student_rules.ensure_can_access(
        student_repo.get_student(path_param(event, "id", not_found=MSG_STUDENT_NOT_FOUND)), user
    )
    if not notice_rules.can_have_notices(student):
        return json_response(200, [])
    events = notice_rules.open_events(event_repo.list_all())
    if not events:
        return json_response(200, [])
    exams = exam_repo.list_by_student(student.id)
    belts = belt_repo.list_belts()
    return json_response(200, notice_rules.exam_notices(student, belts, events, exams))
