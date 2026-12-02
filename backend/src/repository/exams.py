"""Persistence of exams in the ``Exams`` table.

Keys: PK ``event_id``, SK ``student_id`` (one exam per event and student);
GSI ``by_student`` (PK ``student_id``, SK ``event_id``) for a student's history.

Four transactions write here: the attendance (``create_exam``, RN005), the
sensei's decision (``decide_exam``, RN008–RN010), the removal of the
attendance (``remove_exam``, RN020, #199) and the closing of the event that
removes the attendances still in progress (``close_event_removing``, RN016,
RN020, #211). Together they keep at most one
exam in progress per student through the ``exam_in_progress_id`` marker on
the student (RN005), written and removed with ``exam_in_progress_event_id``
(the exam's event, since #198).

Every read by key here is strongly consistent (``ConsistentRead=True``): the
exam read by the handlers (``get_exam``) and the re-reads that pick the error
of a refused transaction. An eventually consistent read may return, for about
a second after a write, the item from before it (or none right after it was
created), which answered a false 404, or the wrong error, right after the
attendance or the decision (#78).
"""

import logging
import random
import time
from collections.abc import Callable, Sequence
from datetime import date
from typing import Any

from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from domain.decisions import (
    MSG_DECISION_TRY_AGAIN,
    MSG_GRADUATION_CHANGED,
    MSG_NO_SENSEI,
    MSG_ONLY_SENSEI,
)
from domain.eligibility import ExamKind
from domain.errors import (
    MSG_SERVICE_BUSY,
    ConflictError,
    DomainError,
    ForbiddenError,
    NotFoundError,
    ServiceUnavailableError,
    ValidationError,
)
from domain.event_closing import MSG_EVENT_ALREADY_CLOSED, MSG_IN_PROGRESS_LIST_CHANGED
from domain.events import MSG_EVENT_TRY_AGAIN, EventStatus, ExamEvent
from domain.exams import (
    MSG_ALREADY_CONFIRMED,
    MSG_EVENT_CLOSED,
    MSG_EVENT_NOT_FOUND,
    MSG_EXAM_DECIDED,
    MSG_EXAM_NOT_FOUND,
    MSG_IN_PROGRESS_ELSEWHERE,
    MSG_REMOVAL_TRY_AGAIN,
    MSG_STUDENT_CHANGED,
    MSG_STUDENT_INACTIVE,
    MSG_STUDENT_NOT_FOUND,
    MSG_TRY_AGAIN,
    Exam,
    ExamStatus,
    Graduation,
    InProgressMarker,
    in_progress_elsewhere_message,
)
from domain.settings import SETTINGS_ID
from domain.students import Student
from repository import answers as answer_repo
from repository import events as event_repo
from repository.events import ExamCounters
from repository.students import in_progress_marker
from repository.tables import (
    EVENTS_TABLE_ENV,
    EXAM_COUNT,
    EXAM_IN_PROGRESS,
    EXAM_IN_PROGRESS_EVENT,
    EXAM_REMOVALS,
    EXAMS_TABLE_ENV,
    SETTINGS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    THROTTLING_ERRORS,
    batch_get,
    get_item_or_busy,
    paginate,
    raise_if_throttled,
    table,
)

logger = logging.getLogger(__name__)

BY_STUDENT_INDEX = "by_student"

_MAX_ATTEMPTS = 4
_BACKOFF_SECONDS = 0.05

# Order of the items in the attendance transaction (CancellationReasons follow it).
_PUT_EXAM, _UPDATE_EVENT, _UPDATE_STUDENT = range(3)
# Order of the items in the decision transaction.
_DECIDE_EXAM, _UPDATE_STUDENT_DECISION, _CHECK_SENSEI = range(3)
# Order of the items in the removal transaction (RN020); the student's update
# is last because it is left out when there is nothing to change on him.
_REMOVE_EXAM, _UPDATE_EVENT_REMOVAL, _PUT_PENDING_REMOVAL, _UPDATE_STUDENT_REMOVAL = range(4)

_CANCELLED = "TransactionCanceledException"
_CONDITION_FAILED = "ConditionalCheckFailed"
_CONFLICT = "TransactionConflict"
# Cancellation reasons of an item throttled inside the transaction.
_THROTTLED_REASONS = frozenset({"ThrottlingError", "ProvisionedThroughputExceeded"})


def _to_item(exam: Exam) -> dict[str, Any]:
    return {key: value for key, value in exam.to_dict().items() if value is not None}


def _source(item: dict[str, Any]) -> Graduation | None:
    """Graduation of the attendance; None for exams confirmed before it was stored."""
    if "source_belt_id" not in item:
        return None
    return Graduation(
        belt_id=item["source_belt_id"],
        belt_since=date.fromisoformat(item["source_belt_since"]),
        stripes=int(item["source_stripes"]),
    )


def _from_item(item: dict[str, Any]) -> Exam:
    return Exam(
        id=item["id"],
        event_id=item["event_id"],
        student_id=item["student_id"],
        target_belt_id=item["target_belt_id"],
        kind=ExamKind(item["kind"]),
        status=ExamStatus(item["status"]),
        decided_by_id=item.get("decided_by_id"),
        decided_at=item.get("decided_at"),
        notes=item.get("notes"),
        created_by=item["created_by"],
        created_at=item["created_at"],
        source=_source(item),
    )


def student_has_exams(student_id: str) -> bool:
    """Return whether the student has at least one exam.

    Raises:
        ServiceUnavailableError: If the ``by_student`` index kept throttling (503).
    """
    try:
        response = table(EXAMS_TABLE_ENV).query(
            IndexName=BY_STUDENT_INDEX,
            KeyConditionExpression=Key("student_id").eq(student_id),
            Limit=1,
        )
    except ClientError as exc:
        raise_if_throttled(exc, f"Query on Exams (index {BY_STUDENT_INDEX})")
        raise
    return bool(response.get("Items"))


def event_has_exams(event_id: str) -> bool:
    """Return whether the event has at least one exam.

    Raises:
        ServiceUnavailableError: If the exams table kept throttling (503).
    """
    try:
        response = table(EXAMS_TABLE_ENV).query(
            KeyConditionExpression=Key("event_id").eq(event_id),
            Limit=1,
        )
    except ClientError as exc:
        raise_if_throttled(exc, "Query on Exams")
        raise
    return bool(response.get("Items"))


def get_exam(event_id: str, student_id: str) -> Exam | None:
    """Return the exam of a student in an event, or None.

    Strongly consistent: the exam sheet, a marking or the decision right after
    the attendance must find the exam, and the sheet right after the decision
    must show it decided (RN005–RN010).

    Raises:
        ServiceUnavailableError: If the exams table kept throttling (503).
    """
    key = {"event_id": event_id, "student_id": student_id}
    item = get_item_or_busy(table(EXAMS_TABLE_ENV), key, ConsistentRead=True)
    return _from_item(item) if item else None


def list_by_event(event_id: str, *, consistent: bool = False) -> list[Exam]:
    """Return every exam of an event (follows ``LastEvaluatedKey``).

    Args:
        event_id: The event.
        consistent: Read with ``ConsistentRead=True`` (the table's key, not
            an index, so DynamoDB allows it): an exam written a moment ago
            is already there. Used where the answer decides a refusal, such
            as closing the event (RN016, #198); the lists stay eventual.

    Raises:
        ServiceUnavailableError: If the exams table kept throttling (503).
    """
    options: dict[str, Any] = {"ConsistentRead": True} if consistent else {}
    items = paginate(
        table(EXAMS_TABLE_ENV).query,
        KeyConditionExpression=Key("event_id").eq(event_id),
        **options,
    )
    return [_from_item(item) for item in items]


def list_by_student(student_id: str) -> list[Exam]:
    """Return every exam of a student, from the ``by_student`` index (RN018).

    Follows ``LastEvaluatedKey`` to the last page, with no ``Limit``. A GSI
    only allows eventually consistent reads: an exam written about a second
    ago may still be missing.

    Raises:
        ServiceUnavailableError: If the index kept throttling (503).
    """
    items = paginate(
        table(EXAMS_TABLE_ENV).query,
        IndexName=BY_STUDENT_INDEX,
        KeyConditionExpression=Key("student_id").eq(student_id),
    )
    return [_from_item(item) for item in items]


def resolve_marker(student_id: str, marker: InProgressMarker) -> InProgressMarker:
    """Return the marker with the event of its exam, looked up if it was written before #198.

    A marker written since #198 already has the event and is returned as is,
    with no read. One written before keeps only the exam's id: the student's
    exams are read from the ``by_student`` index (one query, eventually
    consistent) and the event is that of the exam with the marker's id. Those
    exams were confirmed long ago, so the index already has them. If none
    has that id, ``event_id`` stays None.

    Raises:
        ServiceUnavailableError: If the index kept throttling (503).
    """
    if marker.event_id is not None:
        return marker
    for exam in list_by_student(student_id):
        if exam.id == marker.exam_id:
            return InProgressMarker(exam_id=marker.exam_id, event_id=exam.event_id)
    return marker


def holding_event(student_id: str, marker: InProgressMarker) -> ExamEvent | None:
    """Return the event of the exam that holds the student (RN005), or None.

    The event comes from the marker (``resolve_marker``). The exam and the
    event are then read by key and strongly consistent: right after a
    concurrent attendance the exam and the marker were written a moment ago,
    and no read may miss them (#78). None when the marker points to an exam
    that no longer exists (or is another exam) or to an event that no longer
    exists.

    Raises:
        ServiceUnavailableError: If a read kept throttling (503).
    """
    event_id = resolve_marker(student_id, marker).event_id
    if event_id is None:
        return None
    key = {"event_id": event_id, "student_id": student_id}
    exam_item = get_item_or_busy(table(EXAMS_TABLE_ENV), key, ConsistentRead=True)
    if not exam_item or exam_item.get("id") != marker.exam_id:
        return None
    return event_repo.get_event(event_id)


def create_exam(exam: Exam, student: Student | None = None) -> None:
    """Insert the exam born from an attendance confirmation (RN005).

    One transaction writes the exam only if it does not exist yet, the event
    still exists and is open, and the student still exists, is active and has
    no exam in progress (no ``exam_in_progress_id``; the same transaction sets
    it to the new exam's id and ``exam_in_progress_event_id`` to its event,
    RN005, #198). The same transaction adds 1 to
    ``exam_count`` on the event and on the student,
    the counter that the conditional deletes (RN016, RN018) and the guardian's
    graduation lock (RN013) read; the marker is what blocks a graduation edit
    while the exam is in progress (RN005). This closes the race with a
    concurrent confirmation, closing, deletion or graduation edit.
    ``TransactionConflict`` and throttling inside the transaction are retried
    with a short backoff; throttling of the whole request is a 503 at once.

    Args:
        exam: Exam to insert.
        student: Student as read when the target belt and kind were computed.
            When given, the exam is written only if the student's belt, belt
            date and stripes are still those values (RN003, RN004).

    Raises:
        ConflictError: If the attendance was already confirmed, the student
            has an exam in progress in another event (the message names that
            event, ``holding_event``), the student's graduation changed
            meanwhile, or the transaction kept conflicting after every retry.
        NotFoundError: If the event or the student was deleted meanwhile.
        ValidationError: If the event was closed or the student deactivated meanwhile.
        ServiceUnavailableError: If the transaction or the re-read of the event
            or student kept throttling (503).
    """
    items = _attendance_items(exam, student)
    _run_transaction(
        "Attendance",
        lambda: _transact_create(items),
        lambda reasons: _condition_error(exam, student, reasons),
        MSG_TRY_AGAIN,
    )


def _run_transaction(
    label: str,
    transact: Callable[[], None],
    translate: Callable[[list[str | None]], DomainError | None],
    try_again: str,
) -> None:
    """Run a transaction, translating failed conditions and retrying transient causes.

    Shared by the attendance and the decision. Throttling of the whole request
    (``THROTTLING_ERRORS``) already outlasted botocore's retries and becomes a
    503 at once. A cancelled transaction goes to ``translate`` first; with no
    failed condition, ``TransactionConflict`` and throttled items are retried
    with a short backoff and, if they persist, become 409 ``try_again`` and 503.

    Args:
        label: Name of the transaction, for the log.
        transact: Sends the transaction.
        translate: Turns the cancellation reasons (in item order) into the
            error of a failed condition, or None when no condition failed.
        try_again: Message of the 409 when the conflicts persist.

    Raises:
        DomainError: From ``translate``, or 409/503 after every retry.
        ClientError: Any other DynamoDB error, unchanged.
    """
    last_error: DomainError = ConflictError(try_again)
    for attempt in range(_MAX_ATTEMPTS):
        try:
            transact()
            return
        except ClientError as exc:
            code = exc.response["Error"]["Code"]
            if code in THROTTLING_ERRORS:
                logger.warning("%s transaction throttled after botocore retries: %s", label, code)
                raise ServiceUnavailableError(MSG_SERVICE_BUSY) from exc
            if code != _CANCELLED:
                raise
            reasons = [reason.get("Code") for reason in exc.response.get("CancellationReasons", [])]
            error = translate(reasons)
            if error is not None:
                raise error from exc
            if _THROTTLED_REASONS.intersection(reasons):
                last_error = ServiceUnavailableError(MSG_SERVICE_BUSY)
            elif _CONFLICT in reasons:
                last_error = ConflictError(try_again)
            else:
                raise
            if attempt + 1 < _MAX_ATTEMPTS:
                logger.info("%s transaction retry %d after %s", label, attempt + 1, reasons)
                time.sleep(_BACKOFF_SECONDS * 2**attempt * (1 + random.random()))
    raise last_error


def _attendance_items(exam: Exam, student: Student | None) -> list[dict[str, Any]]:
    """Return the items of the attendance transaction, in ``_PUT_EXAM`` order."""
    student_condition = (
        f"attribute_exists(id) AND active = :true AND attribute_not_exists({EXAM_IN_PROGRESS})"
    )
    student_values: dict[str, Any] = {
        ":one": 1,
        ":true": True,
        ":exam_id": exam.id,
        ":event_id": exam.event_id,
    }
    if student is not None:
        # Same serialization as repository.students._to_item.
        student_condition += (
            " AND current_belt_id = :belt AND current_belt_since = :since AND stripes = :stripes"
        )
        student_values |= {
            ":belt": student.current_belt_id,
            ":since": student.current_belt_since.isoformat(),
            ":stripes": student.stripes,
        }
    exams_table = table(EXAMS_TABLE_ENV)
    return [
        {
            "Put": {
                "TableName": exams_table.name,
                "Item": _to_item(exam),
                "ConditionExpression": "attribute_not_exists(event_id)",
            }
        },
        {
            "Update": {
                "TableName": table(EVENTS_TABLE_ENV).name,
                "Key": {"id": exam.event_id},
                "UpdateExpression": f"ADD {EXAM_COUNT} :one",
                "ConditionExpression": "attribute_exists(id) AND #status = :open",
                "ExpressionAttributeNames": {"#status": "status"},
                "ExpressionAttributeValues": {":one": 1, ":open": EventStatus.OPEN.value},
            }
        },
        {
            "Update": {
                "TableName": table(STUDENTS_TABLE_ENV).name,
                "Key": {"id": exam.student_id},
                "UpdateExpression": (
                    f"SET {EXAM_IN_PROGRESS} = :exam_id, {EXAM_IN_PROGRESS_EVENT} = :event_id"
                    f" ADD {EXAM_COUNT} :one"
                ),
                "ConditionExpression": student_condition,
                "ExpressionAttributeValues": student_values,
            }
        },
    ]


def _transact_create(items: list[dict[str, Any]]) -> None:
    table(EXAMS_TABLE_ENV).meta.client.transact_write_items(TransactItems=items)


def _condition_error(
    exam: Exam, student: Student | None, reasons: list[str | None]
) -> DomainError | None:
    """Translate the failed conditions of the attendance transaction.

    ``reasons`` follows the order of the transaction items. A duplicate wins
    over the other reasons; for the event and the student the item is read
    again to tell "deleted" (404) from "closed"/"inactive" (400) and, for the
    student, from "exam in progress in another event" and "graduation
    changed" (both 409). The exam in progress is named by its event
    (``holding_event``, #198). Returns None when no condition failed (e.g.
    only a transaction conflict). The re-reads are strongly consistent, so
    they see the concurrent write that made the condition fail.

    Raises:
        ServiceUnavailableError: If a re-read kept throttling (503).
    """

    def failed(index: int) -> bool:
        return index < len(reasons) and reasons[index] == "ConditionalCheckFailed"

    if failed(_PUT_EXAM):
        return ConflictError(MSG_ALREADY_CONFIRMED)
    if failed(_UPDATE_EVENT):
        item = get_item_or_busy(table(EVENTS_TABLE_ENV), {"id": exam.event_id}, ConsistentRead=True)
        return ValidationError(MSG_EVENT_CLOSED) if item else NotFoundError(MSG_EVENT_NOT_FOUND)
    if failed(_UPDATE_STUDENT):
        item = get_item_or_busy(
            table(STUDENTS_TABLE_ENV), {"id": exam.student_id}, ConsistentRead=True
        )
        if not item:
            return NotFoundError(MSG_STUDENT_NOT_FOUND)
        if not item.get("active", True):
            return ValidationError(MSG_STUDENT_INACTIVE)
        marker = in_progress_marker(item)
        if marker is not None:
            holding = holding_event(exam.student_id, marker)
            return ConflictError(in_progress_elsewhere_message(holding))
        if student is None:
            return ValidationError(MSG_STUDENT_INACTIVE)
        return ConflictError(MSG_STUDENT_CHANGED)
    return None


def _graduation_condition(expected: Graduation) -> tuple[str, dict[str, Any]]:
    """Condition that the student still exists with the expected graduation.

    Same serialization as ``repository.students._to_item``.
    """
    condition = (
        "attribute_exists(id) AND current_belt_id = :belt"
        " AND current_belt_since = :since AND stripes = :stripes"
    )
    values = {
        ":belt": expected.belt_id,
        ":since": expected.belt_since.isoformat(),
        ":stripes": expected.stripes,
    }
    return condition, values


def _decision_items(
    decided: Exam, expected: Graduation, approved: Student | None
) -> list[dict[str, Any]]:
    """Return the items of the decision transaction, in ``_DECIDE_EXAM`` order."""
    sets = ["#status = :result", "decided_by_id = :by", "decided_at = :at"]
    exam_values: dict[str, Any] = {
        ":result": decided.status.value,
        ":by": decided.decided_by_id,
        ":at": decided.decided_at,
        ":exam_id": decided.id,
        ":in_progress": ExamStatus.IN_PROGRESS.value,
    }
    if decided.notes is not None:
        sets.append("notes = :notes")
        exam_values[":notes"] = decided.notes
    exam_update = {
        "Update": {
            "TableName": table(EXAMS_TABLE_ENV).name,
            "Key": {"event_id": decided.event_id, "student_id": decided.student_id},
            "UpdateExpression": "SET " + ", ".join(sets),
            "ConditionExpression": "id = :exam_id AND #status = :in_progress",
            "ExpressionAttributeNames": {"#status": "status"},
            "ExpressionAttributeValues": exam_values,
        }
    }
    condition, values = _graduation_condition(expected)
    # The marker (and its event, #198) is removed only if it is this exam's, or
    # absent (exams confirmed before the marker existed); never another exam's (RN005).
    condition += f" AND (attribute_not_exists({EXAM_IN_PROGRESS}) OR {EXAM_IN_PROGRESS} = :exam_id)"
    values[":exam_id"] = decided.id
    update = f"REMOVE {EXAM_IN_PROGRESS}, {EXAM_IN_PROGRESS_EVENT}"
    if approved is not None:
        # Only the graduation fields: exam_count and the rest are kept.
        update = (
            "SET current_belt_id = :new_belt, current_belt_since = :new_since,"
            " stripes = :new_stripes, updated_at = :updated " + update
        )
        values |= {
            ":new_belt": approved.current_belt_id,
            ":new_since": approved.current_belt_since.isoformat(),
            ":new_stripes": approved.stripes,
            ":updated": approved.updated_at,
        }
    student_item = {
        "Update": {
            "TableName": table(STUDENTS_TABLE_ENV).name,
            "Key": {"id": decided.student_id},
            "UpdateExpression": update,
            "ConditionExpression": condition,
            "ExpressionAttributeValues": values,
        }
    }
    # The sensei who decides must still be the configured one at write time (RN008).
    sensei_check = {
        "ConditionCheck": {
            "TableName": table(SETTINGS_TABLE_ENV).name,
            "Key": {"id": SETTINGS_ID},
            "ConditionExpression": "#sensei = :sub",
            "ExpressionAttributeNames": {"#sensei": "sensei_user_id"},
            "ExpressionAttributeValues": {":sub": decided.decided_by_id},
        }
    }
    return [exam_update, student_item, sensei_check]


def _decision_error(exam: Exam, reasons: list[str | None]) -> DomainError | None:
    """Translate the failed conditions of the decision transaction.

    The sensei comes first, so whoever is no longer the sensei learns nothing
    about the exam: sensei removed → 409; another sensei → 403 (RN008). Exam
    deleted or replaced → 404; already decided → 409 (RN010). Student deleted
    → 404; marked with another exam in progress (only possible with data from
    before the marker) → 409; graduation changed since the attendance → 409.
    Returns None when no condition failed (e.g. only a transaction conflict).
    The re-reads are strongly consistent, so they see the concurrent write that
    made the condition fail.

    Raises:
        ServiceUnavailableError: If a re-read kept throttling (503).
    """

    def failed(index: int) -> bool:
        return index < len(reasons) and reasons[index] == _CONDITION_FAILED

    if failed(_CHECK_SENSEI):
        # Read the table directly: the settings are read again, never cached.
        item = get_item_or_busy(table(SETTINGS_TABLE_ENV), {"id": SETTINGS_ID}, ConsistentRead=True)
        if not item or not item.get("sensei_user_id"):
            return ConflictError(MSG_NO_SENSEI)
        return ForbiddenError(MSG_ONLY_SENSEI)

    if failed(_DECIDE_EXAM):
        key = {"event_id": exam.event_id, "student_id": exam.student_id}
        item = get_item_or_busy(table(EXAMS_TABLE_ENV), key, ConsistentRead=True)
        if not item or item.get("id") != exam.id:
            return NotFoundError(MSG_EXAM_NOT_FOUND)
        return ConflictError(MSG_EXAM_DECIDED)
    if failed(_UPDATE_STUDENT_DECISION):
        item = get_item_or_busy(
            table(STUDENTS_TABLE_ENV), {"id": exam.student_id}, ConsistentRead=True
        )
        if not item:
            return NotFoundError(MSG_STUDENT_NOT_FOUND)
        if item.get(EXAM_IN_PROGRESS, exam.id) != exam.id:
            return ConflictError(MSG_IN_PROGRESS_ELSEWHERE)
        return ConflictError(MSG_GRADUATION_CHANGED)
    return None


def _transact_decision(items: list[dict[str, Any]]) -> None:
    table(EXAMS_TABLE_ENV).meta.client.transact_write_items(TransactItems=items)


def decide_exam(decided: Exam, expected: Graduation, approved: Student | None) -> None:
    """Record the sensei's decision and, if approved, the new graduation (RN008–RN010).

    One transaction updates the exam only if it is still the same exam and in
    progress and, at the same instant, checks that the student still has the
    graduation the decision was based on and that the one deciding is still
    the sensei in the settings (RN008). The student's ``UpdateItem`` removes
    the ``exam_in_progress_id`` marker and ``exam_in_progress_event_id``
    (only if the marker is this exam's or absent),
    freeing the student for another attendance (RN005); on approval it also
    writes the new belt, belt date and stripes (RN009). ``exam_count`` and
    every other attribute are kept. The event is not checked: a closed
    event still accepts decisions (RN008a), and an event with exams is never
    deleted. The marking transactions check the same exam status, so a mark
    never lands after the decision (RN010).

    ``TransactionConflict`` and throttling inside the transaction are retried
    with a short backoff.

    Args:
        decided: The exam with the decision applied (``domain.decisions.decide``).
        expected: Graduation the student must still have.
        approved: The student after approval, or None when the exam failed.

    Raises:
        ForbiddenError: If the sensei was replaced by another user.
        NotFoundError: If the exam or the student was deleted or replaced.
        ConflictError: If the sensei was removed, the exam was already
            decided, the graduation changed or the transaction kept conflicting
            after every retry.
        ServiceUnavailableError: If it kept being throttled.
    """
    items = _decision_items(decided, expected, approved)
    _run_transaction(
        "Decision",
        lambda: _transact_decision(items),
        lambda reasons: _decision_error(decided, reasons),
        MSG_DECISION_TRY_AGAIN,
    )


def _event_removal_item(exam: Exam, discount: bool) -> dict[str, Any]:
    """The event's update in the removal: ``exam_removals`` + 1 and ``exam_count`` - 1.

    Conditioned on the event existing, open or closed: since #210 (decision
    of 2026-12-02) the removal is allowed in a closed event too, so the
    status is not checked. ``exam_count`` is discounted only if
    ``discount``, and then only while it is above zero, so it never goes
    negative. ``discount`` is False only for an exam the counter never
    counted (written by hand; the API counts every attendance).

    Both counters move in a closed event as in an open one, so the guard of
    the closing (``repository.events.close_event``, conditioned on both)
    still sees every removal after a reopening, and the delete of the event
    (``exam_count`` zero) is allowed again once its last exam is removed.
    """
    update = f"ADD {EXAM_REMOVALS} :one"
    condition = "attribute_exists(id)"
    values: dict[str, Any] = {":one": 1}
    if discount:
        update += f", {EXAM_COUNT} :minus_one"
        condition += f" AND {EXAM_COUNT} > :zero"
        values |= {":minus_one": -1, ":zero": 0}
    return {
        "Update": {
            "TableName": table(EVENTS_TABLE_ENV).name,
            "Key": {"id": exam.event_id},
            "UpdateExpression": update,
            "ConditionExpression": condition,
            "ExpressionAttributeValues": values,
        }
    }


def _student_removal_item(exam: Exam, stored: dict[str, Any] | None) -> dict[str, Any] | None:
    """The student's update in the removal, planned from the student as read (strongly consistent).

    Removes ``exam_in_progress_id`` and ``exam_in_progress_event_id`` only if
    the marker is this exam's, like the decision (RN005); subtracts 1 from
    ``exam_count`` only if it is above zero. Each change carries its own
    condition (the marker still this exam's, the counter still above zero),
    plus ``attribute_exists(id)`` so no item is ever created. None when
    there is nothing to change: the student is gone (data the API never
    leaves: a student with exams is not deleted, RN018) or has neither the
    marker of this exam nor a positive counter (an old exam without them).
    """
    if stored is None:
        return None
    removes: list[str] = []
    adds: list[str] = []
    conditions = ["attribute_exists(id)"]
    values: dict[str, Any] = {}
    if stored.get(EXAM_IN_PROGRESS) == exam.id:
        removes = [EXAM_IN_PROGRESS, EXAM_IN_PROGRESS_EVENT]
        conditions.append(f"{EXAM_IN_PROGRESS} = :exam_id")
        values[":exam_id"] = exam.id
    if int(stored.get(EXAM_COUNT, 0)) > 0:
        adds.append(f"{EXAM_COUNT} :minus_one")
        conditions.append(f"{EXAM_COUNT} > :zero")
        values |= {":minus_one": -1, ":zero": 0}
    if not removes and not adds:
        return None
    clauses = []
    if removes:
        clauses.append("REMOVE " + ", ".join(removes))
    if adds:
        clauses.append("ADD " + ", ".join(adds))
    return {
        "Update": {
            "TableName": table(STUDENTS_TABLE_ENV).name,
            "Key": {"id": exam.student_id},
            "UpdateExpression": " ".join(clauses),
            "ConditionExpression": " AND ".join(conditions),
            "ExpressionAttributeValues": values,
        }
    }


def _delete_in_progress_item(exam: Exam) -> dict[str, Any]:
    """The exam's ``Delete`` in a removal: only if it is still this exam (``id``) and in progress.

    A decided exam is never deleted (RN010), and of two simultaneous removals
    only one passes. Shared by the removal of one attendance (``remove_exam``)
    and the closing that removes several (``close_event_removing``).
    """
    return {
        "Delete": {
            "TableName": table(EXAMS_TABLE_ENV).name,
            "Key": {"event_id": exam.event_id, "student_id": exam.student_id},
            "ConditionExpression": "id = :exam_id AND #status = :in_progress",
            "ExpressionAttributeNames": {"#status": "status"},
            "ExpressionAttributeValues": {
                ":exam_id": exam.id,
                ":in_progress": ExamStatus.IN_PROGRESS.value,
            },
        }
    }


def _removal_items(
    exam: Exam,
    removed_by: str,
    removed_at: str,
    discount_event: bool,
    student: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    """Return the items of the removal transaction, in ``_REMOVE_EXAM`` order."""
    items = [
        _delete_in_progress_item(exam),
        _event_removal_item(exam, discount_event),
        answer_repo.pending_removal_put(exam, removed_by, removed_at),
    ]
    student_item = _student_removal_item(exam, student)
    if student_item is not None:
        items.append(student_item)
    return items


def _transact_removal(items: list[dict[str, Any]]) -> None:
    table(EXAMS_TABLE_ENV).meta.client.transact_write_items(TransactItems=items)


def _failed_at(reasons: list[str | None], index: int) -> bool:
    """Whether the item at ``index`` of a cancelled transaction failed its condition."""
    return index < len(reasons) and reasons[index] == _CONDITION_FAILED


def _removed_exam_error(exam: Exam) -> DomainError:
    """Translate the failed condition on the exam: deleted or replaced (404), decided (409).

    The re-read is strongly consistent: it sees the concurrent removal or
    decision that made the condition fail.

    Raises:
        ServiceUnavailableError: If the re-read kept throttling (503).
    """
    key = {"event_id": exam.event_id, "student_id": exam.student_id}
    item = get_item_or_busy(table(EXAMS_TABLE_ENV), key, ConsistentRead=True)
    if not item or item.get("id") != exam.id:
        return NotFoundError(MSG_EXAM_NOT_FOUND)
    return ConflictError(MSG_EXAM_DECIDED)


def remove_exam(exam: Exam, removed_by: str, removed_at: str) -> None:
    """Remove the attendance: delete the exam and free the student, in one transaction (RN020).

    One ``TransactWriteItems`` of three or four items, whatever the number of
    marks of the exam:

    1. ``Delete`` of the exam, only if it is still this exam (``id``) and
       ``IN_PROGRESS``: a decided exam is never deleted (RN010), and of two
       simultaneous removals only one passes;
    2. ``Update`` of the event: ``exam_removals`` + 1 and ``exam_count`` - 1
       (RN016, RN018, #144), only if it exists (open or closed, #210) and
       the counter is above zero;
    3. ``Put`` of the exam's pending removal in ``Answers``
       (``answer_repo.pending_removal_put``): the marks are deleted
       afterwards, in the background, and this record says they may be left;
    4. ``Update`` of the student (``_student_removal_item``): the marker and
       its event leave only if they are this exam's, and ``exam_count`` - 1
       only above zero (RN005, RN013, RN018). Left out when there is
       nothing to change.

    The student is read (strongly consistent) before each attempt to plan
    the fourth item. A failed condition on the student (it changed since
    that read) or on the event's counter (an exam the counter never counted)
    plans again; on the exam or the event it is the answer, after a
    strongly consistent re-read: exam deleted or replaced → 404, decided →
    409 (RN010); event deleted → 404. An event closed (or reopened) between
    the route's read and the write changes nothing: the removal is allowed
    in both (decision of 2026-12-02, #210).
    ``TransactionConflict`` and throttling inside the transaction are
    retried with a short backoff, as in the attendance; throttling of the
    whole request is a 503 at once. Nothing is written in any refusal.

    Args:
        exam: The exam as read by the route (in progress).
        removed_by: ``sub`` of the examiner, kept in the pending removal.
        removed_at: Current UTC timestamp.

    Raises:
        NotFoundError: If the exam (or the event) is gone or was replaced.
        ConflictError: If the exam was decided meanwhile, or the
            transaction kept conflicting after every attempt.
        ServiceUnavailableError: If a read, the transaction or a re-read kept
            throttling (503).
    """
    discount_event = True
    last_error: DomainError = ConflictError(MSG_REMOVAL_TRY_AGAIN)
    for attempt in range(_MAX_ATTEMPTS):
        student = get_item_or_busy(
            table(STUDENTS_TABLE_ENV), {"id": exam.student_id}, ConsistentRead=True
        )
        items = _removal_items(exam, removed_by, removed_at, discount_event, student)
        try:
            _transact_removal(items)
            return
        except ClientError as exc:
            code = exc.response["Error"]["Code"]
            if code in THROTTLING_ERRORS:
                logger.warning("Removal transaction throttled after botocore retries: %s", code)
                raise ServiceUnavailableError(MSG_SERVICE_BUSY) from exc
            if code != _CANCELLED:
                raise
            reasons = [reason.get("Code") for reason in exc.response.get("CancellationReasons", [])]
            if _failed_at(reasons, _REMOVE_EXAM):
                raise _removed_exam_error(exam) from exc
            if _failed_at(reasons, _UPDATE_EVENT_REMOVAL):
                stored = get_item_or_busy(
                    table(EVENTS_TABLE_ENV), {"id": exam.event_id}, ConsistentRead=True
                )
                if not stored:
                    raise NotFoundError(MSG_EVENT_NOT_FOUND) from exc
                # Open or closed, the status is not a refusal (#210): only
                # the counter that the condition checked is left to explain.
                if int(stored.get(EXAM_COUNT, 0)) <= 0:
                    logger.warning(
                        "Exam %s removed without discounting exam_count of event %s (not counted)",
                        exam.id,
                        exam.event_id,
                    )
                    discount_event = False
                last_error = ConflictError(MSG_REMOVAL_TRY_AGAIN)
                continue
            if _failed_at(reasons, _UPDATE_STUDENT_REMOVAL):
                # The student changed after the read: plan again from a new read.
                last_error = ConflictError(MSG_REMOVAL_TRY_AGAIN)
                continue
            if _THROTTLED_REASONS.intersection(reasons):
                last_error = ServiceUnavailableError(MSG_SERVICE_BUSY)
            elif _CONFLICT in reasons:
                last_error = ConflictError(MSG_REMOVAL_TRY_AGAIN)
            else:
                raise
            if attempt + 1 < _MAX_ATTEMPTS:
                logger.info("Removal transaction retry %d after %s", attempt + 1, reasons)
                time.sleep(_BACKOFF_SECONDS * 2**attempt * (1 + random.random()))
    raise last_error


# --- Closing the event removing the attendances in progress (RN016, RN020; #211) ----------

# Role of each item of the closing transaction (``_closing_items``): the
# CancellationReasons follow the items, and the student's update is left out
# when there is nothing to change, so each item carries its role.
_CLOSING_EVENT, _CLOSING_DELETE, _CLOSING_PENDING, _CLOSING_STUDENT = range(4)


def _read_students(exams: Sequence[Exam]) -> dict[str, dict[str, Any]]:
    """The stored students of ``exams`` by id (one strongly consistent ``BatchGetItem``).

    Strongly consistent because each student's update in the transaction is
    planned from it (``_student_removal_item``), as the removal of one
    attendance reads its student (#78). A missing student is left out.

    Raises:
        ServiceUnavailableError: If the table kept throttling or keys stayed
            unprocessed (503).
    """
    keys = [{"id": student_id} for student_id in sorted({exam.student_id for exam in exams})]
    items = batch_get(table(STUDENTS_TABLE_ENV), keys, consistent=True)
    return {item["id"]: item for item in items}


def _closing_items(
    event: ExamEvent,
    counters: ExamCounters,
    exams: Sequence[Exam],
    removed_by: str,
    removed_at: str,
    students: dict[str, dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[int]]:
    """Return the items of the closing transaction and the role of each, in item order."""
    items = [event_repo.closing_update_item(event, counters, len(exams), removed_at)]
    roles = [_CLOSING_EVENT]
    for exam in exams:
        items += [
            _delete_in_progress_item(exam),
            answer_repo.pending_removal_put(exam, removed_by, removed_at),
        ]
        roles += [_CLOSING_DELETE, _CLOSING_PENDING]
        student_item = _student_removal_item(exam, students.get(exam.student_id))
        if student_item is not None:
            items.append(student_item)
            roles.append(_CLOSING_STUDENT)
    return items, roles


def _transact_closing(items: list[dict[str, Any]]) -> None:
    table(EXAMS_TABLE_ENV).meta.client.transact_write_items(TransactItems=items)


def _refused_closing(event_id: str, exc: ClientError) -> bool:
    """Tell why the event's condition failed, from a strongly consistent re-read.

    Returns:
        False when the event is still there and open: its counters changed
        (an attendance or a removal after the read); the caller checks the
        exams in progress again.

    Raises:
        NotFoundError: If the event was deleted meanwhile.
        ConflictError: If it was closed meanwhile ("O evento já está encerrado.").
        ServiceUnavailableError: If the re-read kept throttling (503).
    """
    stored = get_item_or_busy(table(EVENTS_TABLE_ENV), {"id": event_id}, ConsistentRead=True)
    if not stored:
        raise NotFoundError(MSG_EVENT_NOT_FOUND) from exc
    if stored.get("status") != EventStatus.OPEN.value:
        raise ConflictError(MSG_EVENT_ALREADY_CLOSED) from exc
    logger.info("Closing of event %s refused: its exam counters changed", event_id)
    return False


def close_event_removing(
    event: ExamEvent,
    counters: ExamCounters,
    exams: Sequence[Exam],
    removed_by: str,
    removed_at: str,
) -> bool:
    """Close the event and remove the attendances of ``exams``, all or nothing (RN016, RN020).

    One ``TransactWriteItems`` of at most 100 items, each item once:

    1. ``Update`` of the event (``event_repo.closing_update_item``):
       ``CLOSED``, ``exam_count`` - N and ``exam_removals`` + N, only if it
       is still open with the counters read with it;
    2. per exam, ``Delete`` of the exam, only if it is still this exam and in
       progress (``_delete_in_progress_item``, as in ``remove_exam``);
    3. per exam, ``Put`` of its pending removal in ``Answers``
       (``answer_repo.pending_removal_put``): its marks go in the background;
    4. per exam, ``Update`` of the student (``_student_removal_item``): the
       marker and its event leave only if they are this exam's, and
       ``exam_count`` - 1 only above zero; left out when there is nothing to
       change.

    So the event is never closed with an exam in progress, and no exam is
    deleted while the event stays open. With ``exams`` empty, only the
    event's update (the closing guarded as in #198).

    The students are read (strongly consistent) before the first attempt,
    and again when a student's condition failed (he changed after the read):
    the transaction is then planned again. ``TransactionConflict`` (e.g. a
    marking holding the event item) and throttling inside the transaction
    are retried with a short backoff, up to ``_MAX_ATTEMPTS`` in all;
    throttling of the whole request is a 503 at once. Nothing is written in
    any refusal.

    Args:
        event: The event as read (open).
        counters: Its counters, read with it before the exams.
        exams: The exams in progress to delete (``domain.event_closing.exams_to_remove``),
            at most ``MAX_REMOVALS_ON_CLOSE``.
        removed_by: ``sub`` of the examiner, kept in each pending removal.
        removed_at: Current UTC timestamp: the event's ``updated_at`` and each
            pending removal's ``removed_at``.

    Returns:
        True if written; False if only the event's counters changed after the
        read (the caller checks the exams in progress again).

    Raises:
        NotFoundError: If the event was deleted meanwhile.
        ConflictError: If the event was closed meanwhile ("O evento já está
            encerrado."), an exam was decided, removed or replaced meanwhile
            ("A lista de alunos com exame em andamento mudou…"), or the
            transaction kept conflicting after every attempt ("Outra
            alteração está em andamento. Tente de novo.").
        ServiceUnavailableError: If a read, the transaction or the re-read
            kept throttling (503).
    """
    students = _read_students(exams)
    last_error: DomainError = ConflictError(MSG_EVENT_TRY_AGAIN)
    for attempt in range(_MAX_ATTEMPTS):
        items, roles = _closing_items(event, counters, exams, removed_by, removed_at, students)
        try:
            _transact_closing(items)
            return True
        except ClientError as exc:
            code = exc.response["Error"]["Code"]
            if code in THROTTLING_ERRORS:
                logger.warning("Closing transaction throttled after botocore retries: %s", code)
                raise ServiceUnavailableError(MSG_SERVICE_BUSY) from exc
            if code != _CANCELLED:
                raise
            reasons = [reason.get("Code") for reason in exc.response.get("CancellationReasons", [])]
            failed = {
                role
                for role, reason in zip(roles, reasons, strict=False)
                if reason == _CONDITION_FAILED
            }
            if _CLOSING_EVENT in failed:
                return _refused_closing(event.id, exc)
            if _CLOSING_DELETE in failed:
                # Decided, removed or replaced after the exams were read.
                raise ConflictError(MSG_IN_PROGRESS_LIST_CHANGED) from exc
            if _CLOSING_STUDENT in failed:
                # A student changed after the read: plan again from a new read.
                students = _read_students(exams)
                last_error = ConflictError(MSG_EVENT_TRY_AGAIN)
                continue
            if _THROTTLED_REASONS.intersection(reasons):
                last_error = ServiceUnavailableError(MSG_SERVICE_BUSY)
            elif _CONFLICT in reasons:
                last_error = ConflictError(MSG_EVENT_TRY_AGAIN)
            else:
                raise
            if attempt + 1 < _MAX_ATTEMPTS:
                logger.info("Closing transaction retry %d after %s", attempt + 1, reasons)
                time.sleep(_BACKOFF_SECONDS * 2**attempt * (1 + random.random()))
    raise last_error
