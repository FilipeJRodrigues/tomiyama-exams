"""Exam routes inside an event, examiners only (RN005–RN007).

- ``POST /events/{id}/exams``: confirm a student's attendance (body
  ``{"student_id": ...}``); creates the exam in progress with target belt and
  kind computed on the event date.
- ``GET /events/{id}/exams``: list the event's exams, with the student's name,
  sorted by name; ``?include=marked_count`` adds the number of marks of each
  exam in progress (#211).
- ``GET /events/{id}/exams/{student_id}``: the exam sheet (§ 6.4): exam, event,
  student, target belt, the belt's items in sheet order with their answers,
  and the score per kind (RN007, always recomputed).
- ``PUT /events/{id}/exams/{student_id}/answers/{requirement_id}``: mark an
  item (body ``{"correct": true|false}``), replacing any previous mark (RN006).
- ``DELETE`` on the same path: unmark the item (back to "not marked").
- ``POST /events/{id}/exams/{student_id}/decision``: the sensei approves or
  fails the exam (body ``{"result": "APPROVED"|"FAILED", "notes": ...}``),
  updating the student's graduation on approval (RN008–RN010).
- ``DELETE /events/{id}/exams/{student_id}``: remove an attendance confirmed
  by mistake (RN020): the exam in progress and its marks are deleted and the
  student is free again, as before the attendance; 204. Allowed in an open
  or a closed event (#210).

The sheet's items are the target belt's items of one requirement profile
(``domain.exams.sheet_profile_id``: the profile of the event), read only by
``_sheet_items``: the sheet and the score after a mark or unmark never
include the copies of the belt in other profiles, and ``ensure_can_mark``
refuses marking or unmarking them.
"""

import logging
from typing import Any

from domain import answers as answer_rules
from domain import dates, scoring, validation
from domain import decisions as decision_rules
from domain import exams as exam_rules
from domain.answers import ExamAnswer
from domain.errors import ConflictError, NotFoundError, ValidationError
from domain.events import ExamEvent
from domain.exams import (
    MSG_ALREADY_CONFIRMED,
    MSG_EVENT_NOT_FOUND,
    MSG_EXAM_NOT_FOUND,
    MSG_STUDENT_NOT_FOUND,
    Exam,
    ExamStatus,
)
from domain.names import name_sort_key
from domain.requirements import MSG_REQUIREMENT_NOT_FOUND, Requirement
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
from repository import answers as answer_repo
from repository import belts as belt_repo
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirements as requirement_repo
from repository import settings as settings_repo
from repository import students as student_repo

logger = logging.getLogger(__name__)

# Optional ``include`` of ``GET /events/{id}/exams`` (#211).
INCLUDE_MARKED_COUNT = "marked_count"
MSG_INVALID_INCLUDE = "Parâmetro include: use marked_count"


def _event_or_404(event_id: str) -> ExamEvent:
    exam_event = event_repo.get_event(event_id)
    if exam_event is None:
        raise NotFoundError(MSG_EVENT_NOT_FOUND)
    return exam_event


def _exam_view(exam: Exam, student_name: str | None) -> dict[str, Any]:
    return {**exam.to_dict(), "student_name": student_name}


@api_handler
def confirm_attendance(event: Event, context: Any) -> Response:
    """Confirm a student's attendance at an open event (RN005)."""
    user = current_user(event)
    require_examiner(user)
    exam_event = _event_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    student_id = validation.required_str(json_body(event), "student_id", "Aluno", 64)
    student = student_repo.get_student(student_id)
    if student is None:
        raise NotFoundError(MSG_STUDENT_NOT_FOUND)
    # Early answer for the common repeat; the conditional write below still
    # guarantees uniqueness under concurrency.
    if exam_repo.get_exam(exam_event.id, student.id) is not None:
        raise ConflictError(MSG_ALREADY_CONFIRMED)
    exam = exam_rules.confirm_attendance(
        exam_event,
        student,
        belt_repo.list_belts(),
        confirmed_by=user.sub,
        now_iso=dates.utc_now_iso(),
    )
    exam_repo.create_exam(exam, student)
    logger.info(
        "Attendance of student %s at event %s confirmed by %s (exam %s, %s)",
        student.id,
        exam_event.id,
        user.sub,
        exam.id,
        exam.kind,
    )
    return json_response(201, _exam_view(exam, student.full_name))


def _includes_marked_count(event: Event) -> bool:
    """Read the optional ``include`` query parameter of the event's exam list (#211).

    Absent: False. ``marked_count``: True. Anything else, empty or repeated
    (the HTTP API joins repeated values with commas) → 400.
    """
    raw = query_param(event, "include")
    if raw is None:
        return False
    if raw != INCLUDE_MARKED_COUNT:
        raise ValidationError(MSG_INVALID_INCLUDE)
    return True


@api_handler
def list_event_exams(event: Event, context: Any) -> Response:
    """List the exams of an event, sorted by student name.

    With ``?include=marked_count`` (#211, the window that closes the event
    removing the attendances of the exams in progress, RN016/RN020), each
    exam in progress also has ``marked_count``, the number of its marks
    (``answer_repo.count_answers``, one strongly consistent ``COUNT`` per
    exam in progress), and each decided exam ``marked_count`` null; the
    event's exams are then read strongly consistent too, since the window
    decides on them. Without the parameter, the list is unchanged
    (eventually consistent, no read of ``Answers``).

    Checks, in order: login (401), examiner (403), ``include`` (400), event (404).
    """
    require_examiner(current_user(event))
    with_marked_count = _includes_marked_count(event)
    exam_event = _event_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    exams = exam_repo.list_by_event(exam_event.id, consistent=with_marked_count)
    names = student_repo.get_names(exam.student_id for exam in exams)
    views = [_exam_view(exam, names.get(exam.student_id)) for exam in exams]
    if with_marked_count:
        for view, exam in zip(views, exams, strict=True):
            in_progress = exam.status == ExamStatus.IN_PROGRESS
            view["marked_count"] = answer_repo.count_answers(exam.id) if in_progress else None
    views.sort(key=lambda view: name_sort_key(view["student_name"], view["student_id"]))
    return json_response(200, views)


def _exam_or_404(event_id: str, student_id: str) -> Exam:
    exam = exam_repo.get_exam(event_id, student_id)
    if exam is None:
        raise NotFoundError(MSG_EXAM_NOT_FOUND)
    return exam


def _requirement_or_404(requirement_id: str) -> Requirement:
    requirement = requirement_repo.get_requirement(requirement_id)
    if requirement is None:
        raise NotFoundError(MSG_REQUIREMENT_NOT_FOUND)
    return requirement


def _correct_by_item(answers: dict[str, ExamAnswer]) -> dict[str, bool]:
    return {requirement_id: answer.correct for requirement_id, answer in answers.items()}


def _sheet_items(exam_event: ExamEvent, exam: Exam) -> list[Requirement]:
    """Return the items of the exam's sheet, in sheet order (RN006, RN007).

    The target belt's items of the sheet profile only: the profile of the
    event (``exam_rules.sheet_profile_id``), the main one by default. Every
    reader of the sheet's items goes through here: the sheet
    and the score after a mark or unmark. One query on ``by_profile_belt``,
    which reads only that profile's items of the belt (until the v2
    migration finished, the main profile comes from a ``Scan`` of the table,
    filtered).
    """
    return requirement_repo.list_profile_belt(
        exam_rules.sheet_profile_id(exam_event), exam.target_belt_id
    )


@api_handler
def get_exam_sheet(event: Event, context: Any) -> Response:
    """Return everything the exam screen shows (§ 6.4) in one call."""
    require_examiner(current_user(event))
    exam_event = _event_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    exam = _exam_or_404(
        exam_event.id, path_param(event, "student_id", not_found=MSG_EXAM_NOT_FOUND)
    )
    student = student_repo.get_student(exam.student_id)
    target_belt = belt_repo.get_belt(exam.target_belt_id)
    requirements = _sheet_items(exam_event, exam)
    answers = answer_repo.list_by_exam(exam.id)
    items = [
        {
            **requirement.to_dict(),
            "answer": answers[requirement.id].to_dict() if requirement.id in answers else None,
        }
        for requirement in requirements
    ]
    student_view = None
    if student is not None:
        student_view = {
            "id": student.id,
            "full_name": student.full_name,
            "birth_date": student.birth_date.isoformat(),
        }
    body = {
        "exam": _exam_view(exam, student.full_name if student else None),
        "event": exam_event.to_dict(),
        "student": student_view,
        "target_belt": target_belt.to_dict() if target_belt else None,
        "items": items,
        "summary": scoring.summary(requirements, _correct_by_item(answers)),
    }
    return json_response(200, body)


def _marking_context(event: Event) -> tuple[ExamEvent, Exam, Requirement]:
    exam_event = _event_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    exam = _exam_or_404(
        exam_event.id, path_param(event, "student_id", not_found=MSG_EXAM_NOT_FOUND)
    )
    return (
        exam_event,
        exam,
        _requirement_or_404(
            path_param(event, "requirement_id", not_found=MSG_REQUIREMENT_NOT_FOUND)
        ),
    )


def _summary_after(
    exam_event: ExamEvent, exam: Exam, requirement_id: str, answer: ExamAnswer | None
) -> dict[str, Any]:
    """Recompute the score (RN007) with this request's write applied.

    The answers query is strongly consistent, so it already sees this write and
    any mark written just before; applying our own write again is a safeguard
    for the caller's optimistic update. The totals come from the sheet's items
    (``_sheet_items``, read from a GSI), which are always eventually
    consistent.
    """
    answers = _correct_by_item(answer_repo.list_by_exam(exam.id))
    if answer is None:
        answers.pop(requirement_id, None)
    else:
        answers[requirement_id] = answer.correct
    return scoring.summary(_sheet_items(exam_event, exam), answers)


@api_handler
def mark_answer(event: Event, context: Any) -> Response:
    """Mark an item as correct or wrong, replacing any previous mark (RN006)."""
    user = current_user(event)
    require_examiner(user)
    exam_event, exam, requirement = _marking_context(event)
    correct = answer_rules.parse_correct(json_body(event))
    answer = answer_rules.mark(
        exam,
        exam_event,
        requirement,
        correct=correct,
        marked_by=user.sub,
        now_iso=dates.utc_now_iso(),
    )
    answer_repo.save_answer(exam, answer)
    logger.info(
        "Item %s of exam %s marked %s by %s", requirement.id, exam.id, answer.correct, user.sub
    )
    body = {
        "answer": answer.to_dict(),
        "summary": _summary_after(exam_event, exam, requirement.id, answer),
    }
    return json_response(200, body)


@api_handler
def unmark_answer(event: Event, context: Any) -> Response:
    """Unmark an item (back to "not marked"), with the same locks as marking."""
    user = current_user(event)
    require_examiner(user)
    exam_event, exam, requirement = _marking_context(event)
    answer_rules.ensure_can_mark(exam, exam_event, requirement)
    if answer_repo.delete_answer(exam, requirement.id):
        logger.info("Item %s of exam %s unmarked by %s", requirement.id, exam.id, user.sub)
    body = {"answer": None, "summary": _summary_after(exam_event, exam, requirement.id, None)}
    return json_response(200, body)


@api_handler
def decide_exam(event: Event, context: Any) -> Response:
    """Approve or fail an exam; only the sensei decides (RN008–RN010).

    The sensei is read from the settings at each request. A closed event still
    accepts the decision (RN008a). On approval the student's graduation is
    updated in the same transaction (RN009); the decision is refused if the
    graduation changed since the attendance.
    """
    user = current_user(event)
    require_examiner(user)
    exam_event = _event_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    exam = _exam_or_404(
        exam_event.id, path_param(event, "student_id", not_found=MSG_EXAM_NOT_FOUND)
    )
    settings = settings_repo.get_settings()
    decision_rules.ensure_is_sensei(user, settings.sensei_user_id if settings else None)
    decision_rules.ensure_in_progress(exam)
    decision = decision_rules.parse_decision(json_body(event))
    student = student_repo.get_student(exam.student_id)
    if student is None:
        raise NotFoundError(MSG_STUDENT_NOT_FOUND)
    # The belts are only needed for exams confirmed before the source graduation was stored.
    belts = belt_repo.list_belts() if exam.source is None else []
    expected = decision_rules.expected_graduation(exam, student, belts)
    now_iso = dates.utc_now_iso()
    decided = decision_rules.decide(exam, decision, decided_by=user.sub, now_iso=now_iso)
    approved = None
    if decided.status == ExamStatus.APPROVED:
        approved = decision_rules.approved_student(exam, student, exam_event, now_iso)
    exam_repo.decide_exam(decided, expected, approved)
    logger.info(
        "Exam %s (%s) of student %s decided %s by %s",
        exam.id,
        exam.kind,
        student.id,
        decided.status,
        user.sub,
    )
    body = {
        "exam": _exam_view(decided, student.full_name),
        "student": approved.to_dict() if approved else None,
    }
    return json_response(200, body)


@api_handler
def remove_attendance(event: Event, context: Any) -> Response:
    """Remove an attendance confirmed by mistake (RN020, decision of 2026-11-30, #199).

    Any examiner; only an exam in progress (409 "Exame já decidido"), with
    or without marks, in an open or a closed event (decision of 2026-12-02,
    #210: no need to reopen the event; the attendance and the marking are
    still refused in a closed event, RN016). One
    transaction deletes the exam, frees the student (the marker and its
    event, ``exam_count`` - 1) and adjusts the event (``exam_count`` - 1,
    ``exam_removals`` + 1), and records that the exam's marks are to be
    deleted (``repository.exams.remove_exam``). The marks and their
    ``answer_count`` are then deleted in the background
    (``handlers.exam_removal_cleanup``), started here: if it cannot be
    started, the answer is still 204 (the removal is done) and the next
    cleanup run finishes it.
    """
    user = current_user(event)
    require_examiner(user)
    exam_event = _event_or_404(path_param(event, "id", not_found=MSG_EVENT_NOT_FOUND))
    exam = _exam_or_404(
        exam_event.id, path_param(event, "student_id", not_found=MSG_EXAM_NOT_FOUND)
    )
    exam_rules.ensure_can_remove(exam, exam_event)
    exam_repo.remove_exam(exam, removed_by=user.sub, removed_at=dates.utc_now_iso())
    logger.info(
        "Attendance of student %s at event %s removed by %s (exam %s deleted)",
        exam.student_id,
        exam_event.id,
        user.sub,
        exam.id,
    )
    answer_repo.start_cleanup(exam.id)
    return no_content()
