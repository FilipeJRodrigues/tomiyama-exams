"""Persistence of exam answers in the ``Answers`` table (RN006).

Keys: PK ``exam_id`` (the exam's UUID), SK ``requirement_id``: one answer per
(exam, item), as § 3.6 asks. Keying by the exam's UUID, not by
``event_id#student_id``, keeps answers of a deleted exam from showing up in a
new exam of the same student and event.

Every write is a transaction that also checks, at the same instant, that the
exam still exists and is in progress (RN010) and that the event is still open
(RN016). The first answer of an item adds 1 to the requirement's
``answer_count`` (unmarking subtracts 1), the counter the conditional delete of
a requirement reads, so an item with answers is never deleted nor moved to
another belt or kind (``repository.requirements.save_requirement``), even when
the two requests race. Replacing a mark also checks that the item is still in
the exam's target belt. The item's requirement profile is not checked here: it
never changes, so ``domain.answers.ensure_can_mark`` checks it on the read.

``TransactionConflict`` and throttling (low provisioned capacity) are retried
with backoff; if they persist the request ends in 409 or 503, never in 500.

**Answers of a removed exam (RN020, #199).** The transaction that removes an
attendance deletes the exam and, in the same transaction, writes a *pending
removal* (``pending_removal_put``): an item of the reserved partition
``REMOVALS_PARTITION`` (never an exam's UUID) whose sort key is the removed
exam's id. From that commit on no answer of the exam is written any more
(every marking checks the exam in its own transaction), so its answers are
a fixed set. The background cleanup (``handlers.exam_removal_cleanup``)
deletes them one by one (``discard_answer``: the answer and its -1 on
``answer_count`` in one transaction, so a retry never discounts twice) and
then the pending removal (``finish_removal``). The pending removal is what
makes the cleanup resumable: as long as it exists, some answers may be left.
"""

import logging
import random
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from domain.answers import (
    MSG_EXAM_DECIDED,
    MSG_ITEM_NOT_IN_BELT,
    MSG_MARK_TRY_AGAIN,
    ExamAnswer,
)
from domain.errors import (
    MSG_SERVICE_BUSY,
    ConflictError,
    DomainError,
    NotFoundError,
    ServiceUnavailableError,
    ValidationError,
)
from domain.events import EventStatus
from domain.exams import MSG_EVENT_CLOSED, MSG_EVENT_NOT_FOUND, MSG_EXAM_NOT_FOUND, Exam, ExamStatus
from domain.requirements import MSG_REQUIREMENT_NOT_FOUND
from repository import background
from repository.tables import (
    ANSWER_COUNT,
    ANSWERS_TABLE_ENV,
    BACKOFF_BASE_SECONDS,
    BACKOFF_CAP_SECONDS,
    EVENTS_TABLE_ENV,
    EXAMS_TABLE_ENV,
    REQUIREMENTS_TABLE_ENV,
    RETRYABLE_WRITE_ERRORS,
    THROTTLING_ERRORS,
    DeadlineExceededError,
    count_items,
    get_item_or_busy,
    paginate,
    retry_throttled,
    table,
)

logger = logging.getLogger(__name__)

# Create/replace may alternate when another examiner marks or unmarks the same
# item at the same time; each switch uses one attempt.
_MAX_ATTEMPTS = 6
_BACKOFF_SECONDS = 0.05

# Order of the items in every answer transaction (CancellationReasons follow it).
# ``_CHECK_REQUIREMENT`` is the requirement update (insert, unmark) or check (replace).
_CHECK_EXAM, _CHECK_EVENT, _WRITE_ANSWER, _CHECK_REQUIREMENT = range(4)

_CANCELLED = "TransactionCanceledException"
_CONDITION_FAILED = "ConditionalCheckFailed"
_CONFLICT = "TransactionConflict"
# Cancellation reasons of an item throttled inside the transaction.
_THROTTLED_REASONS = frozenset({"ThrottlingError", "ProvisionedThroughputExceeded"})


def _from_item(item: dict[str, Any]) -> ExamAnswer:
    return ExamAnswer(
        exam_id=item["exam_id"],
        requirement_id=item["requirement_id"],
        correct=bool(item["correct"]),
        marked_by=item["marked_by"],
        marked_at=item["marked_at"],
    )


def list_by_exam(exam_id: str) -> dict[str, ExamAnswer]:
    """Return the answers of an exam indexed by requirement id (follows pagination).

    Strongly consistent on every page: the summary returned right after a mark
    (RN007) and the exam sheet (RN006) must include a mark another examiner
    wrote milliseconds before. Costs 1 RCU per 4 KB instead of 0.5.
    """
    items = paginate(
        table(ANSWERS_TABLE_ENV).query,
        KeyConditionExpression=Key("exam_id").eq(exam_id),
        ConsistentRead=True,
    )
    answers = (_from_item(item) for item in items)
    return {answer.requirement_id: answer for answer in answers}


def count_answers(exam_id: str) -> int:
    """Return how many answers (marks) the exam has, without reading them (RN020, #211).

    One strongly consistent ``Query`` with ``Select="COUNT"`` on the exam's
    partition, every page summed (``tables.count_items``): the window that
    closes an event removing its attendances shows this number before the
    examiner confirms, so a mark written a moment ago must be in it. It is
    the same number as ``marked`` of THEORY plus PRACTICE in the exam sheet
    (every answer is of an item of the sheet). Costs what reading the answers
    would (1 RCU per 4 KB, about 0.27 KB per answer), at least 1 RCU.

    The reserved partition ``REMOVALS_PARTITION`` is never an exam's answers:
    0, without reading.

    Raises:
        ServiceUnavailableError: If the table kept throttling (503).
    """
    if exam_id == REMOVALS_PARTITION:
        logger.warning("Answers of the reserved partition %s not counted as an exam's", exam_id)
        return 0
    return count_items(
        table(ANSWERS_TABLE_ENV).query,
        KeyConditionExpression=Key("exam_id").eq(exam_id),
        ConsistentRead=True,
    )


def _guards(exam: Exam) -> list[dict[str, Any]]:
    """Checks of ``_CHECK_EXAM`` and ``_CHECK_EVENT``: exam in progress, event open."""
    return [
        {
            "ConditionCheck": {
                "TableName": table(EXAMS_TABLE_ENV).name,
                "Key": {"event_id": exam.event_id, "student_id": exam.student_id},
                "ConditionExpression": "id = :exam_id AND #status = :in_progress",
                "ExpressionAttributeNames": {"#status": "status"},
                "ExpressionAttributeValues": {
                    ":exam_id": exam.id,
                    ":in_progress": ExamStatus.IN_PROGRESS.value,
                },
            }
        },
        {
            "ConditionCheck": {
                "TableName": table(EVENTS_TABLE_ENV).name,
                "Key": {"id": exam.event_id},
                "ConditionExpression": "#status = :open",
                "ExpressionAttributeNames": {"#status": "status"},
                "ExpressionAttributeValues": {":open": EventStatus.OPEN.value},
            }
        },
    ]


def _answer_key(exam: Exam, requirement_id: str) -> dict[str, str]:
    return {"exam_id": exam.id, "requirement_id": requirement_id}


def _create_items(exam: Exam, answer: ExamAnswer) -> list[dict[str, Any]]:
    """First answer of the item: insert it and count it on the requirement."""
    item = {
        **_answer_key(exam, answer.requirement_id),
        "event_id": exam.event_id,
        "student_id": exam.student_id,
        "correct": answer.correct,
        "marked_by": answer.marked_by,
        "marked_at": answer.marked_at,
    }
    return [
        *_guards(exam),
        {
            "Put": {
                "TableName": table(ANSWERS_TABLE_ENV).name,
                "Item": item,
                "ConditionExpression": "attribute_not_exists(exam_id)",
            }
        },
        {
            "Update": {
                "TableName": table(REQUIREMENTS_TABLE_ENV).name,
                "Key": {"id": answer.requirement_id},
                "UpdateExpression": f"ADD {ANSWER_COUNT} :one",
                "ConditionExpression": "attribute_exists(id) AND belt_id = :belt",
                "ExpressionAttributeValues": {":one": 1, ":belt": exam.target_belt_id},
            }
        },
    ]


def _replace_items(exam: Exam, answer: ExamAnswer) -> list[dict[str, Any]]:
    """Item already answered: replace the mark (the counter stays as it is).

    The requirement is checked in the same transaction (it exists and is in
    the exam's target belt), so a mark is never written to an item that left
    the belt between the handler's read and the write.
    """
    return [
        *_guards(exam),
        {
            "Update": {
                "TableName": table(ANSWERS_TABLE_ENV).name,
                "Key": _answer_key(exam, answer.requirement_id),
                "UpdateExpression": "SET correct = :correct, marked_by = :by, marked_at = :at",
                "ConditionExpression": "attribute_exists(exam_id)",
                "ExpressionAttributeValues": {
                    ":correct": answer.correct,
                    ":by": answer.marked_by,
                    ":at": answer.marked_at,
                },
            }
        },
        {
            "ConditionCheck": {
                "TableName": table(REQUIREMENTS_TABLE_ENV).name,
                "Key": {"id": answer.requirement_id},
                "ConditionExpression": "attribute_exists(id) AND belt_id = :belt",
                "ExpressionAttributeValues": {":belt": exam.target_belt_id},
            }
        },
    ]


def _delete_items(exam: Exam, requirement_id: str) -> list[dict[str, Any]]:
    """Unmark: delete the answer and discount it from the requirement."""
    return [
        *_guards(exam),
        {
            "Delete": {
                "TableName": table(ANSWERS_TABLE_ENV).name,
                "Key": _answer_key(exam, requirement_id),
                "ConditionExpression": "attribute_exists(exam_id)",
            }
        },
        {
            "Update": {
                "TableName": table(REQUIREMENTS_TABLE_ENV).name,
                "Key": {"id": requirement_id},
                "UpdateExpression": f"ADD {ANSWER_COUNT} :minus_one",
                "ConditionExpression": "attribute_exists(id)",
                "ExpressionAttributeValues": {":minus_one": -1},
            }
        },
    ]


def _transact(items: list[dict[str, Any]]) -> None:
    table(ANSWERS_TABLE_ENV).meta.client.transact_write_items(TransactItems=items)


def _cancellation_reasons(exc: ClientError) -> list[str | None]:
    """Return the reason codes of a cancelled transaction, or re-raise other errors.

    Raises:
        ServiceUnavailableError: If the whole request was throttled; botocore
            already retried it, so another round here would only add latency.
    """
    code = exc.response["Error"]["Code"]
    if code in THROTTLING_ERRORS:
        logger.warning("Answer transaction throttled after botocore retries: %s", code)
        raise ServiceUnavailableError(MSG_SERVICE_BUSY) from exc
    if code != _CANCELLED:
        raise exc
    return [reason.get("Code") for reason in exc.response.get("CancellationReasons", [])]


def _retry_error(reasons: list[str | None]) -> DomainError | None:
    """Return the error to raise if a retryable cause persists, or None if not retryable.

    Throttling → 503 (capacity: the same request may pass later);
    ``TransactionConflict`` → 409 (another marking on the same items).
    """
    if _THROTTLED_REASONS.intersection(reasons):
        return ServiceUnavailableError(MSG_SERVICE_BUSY)
    if _CONFLICT in reasons:
        return ConflictError(MSG_MARK_TRY_AGAIN)
    return None


def _failed(reasons: list[str | None], index: int) -> bool:
    return index < len(reasons) and reasons[index] == _CONDITION_FAILED


def _guard_error(exam: Exam, reasons: list[str | None]) -> DomainError | None:
    """Translate a failed exam or event check, reading the item again.

    Exam deleted or replaced → 404; decided → 409 "Exame já decidido" (RN010).
    Event deleted → 404; closed → 400 "Evento encerrado" (RN016). The re-reads
    are strongly consistent, so they see the concurrent write that made the
    check fail.

    Raises:
        ServiceUnavailableError: If a re-read kept throttling (503); nothing
            was written, since the transaction was refused.
    """
    if _failed(reasons, _CHECK_EXAM):
        key = {"event_id": exam.event_id, "student_id": exam.student_id}
        item = get_item_or_busy(table(EXAMS_TABLE_ENV), key, ConsistentRead=True)
        if not item or item.get("id") != exam.id:
            return NotFoundError(MSG_EXAM_NOT_FOUND)
        return ConflictError(MSG_EXAM_DECIDED)
    if _failed(reasons, _CHECK_EVENT):
        item = get_item_or_busy(table(EVENTS_TABLE_ENV), {"id": exam.event_id}, ConsistentRead=True)
        return ValidationError(MSG_EVENT_CLOSED) if item else NotFoundError(MSG_EVENT_NOT_FOUND)
    return None


def _requirement_error(requirement_id: str) -> DomainError:
    """Translate a failed requirement condition: deleted (404) or moved to another belt (400).

    The re-read is strongly consistent, so a delete a moment ago is a 404.

    Raises:
        ServiceUnavailableError: If the re-read kept throttling (503); nothing
            was written, since the transaction was refused.
    """
    item = get_item_or_busy(
        table(REQUIREMENTS_TABLE_ENV), {"id": requirement_id}, ConsistentRead=True
    )
    if not item:
        return NotFoundError(MSG_REQUIREMENT_NOT_FOUND)
    return ValidationError(MSG_ITEM_NOT_IN_BELT)


def _backoff(attempt: int, error: DomainError) -> None:
    logger.info("Answer transaction retry %d after %s", attempt + 1, type(error).__name__)
    time.sleep(_BACKOFF_SECONDS * 2**attempt * (1 + random.random()))


def save_answer(exam: Exam, answer: ExamAnswer) -> None:
    """Write the mark of an item, replacing any previous one (RN006).

    Tries to insert the first answer; if the item is already answered (also
    when another examiner answered it a moment ago), replaces it instead, so
    the last mark wins. If the answer vanishes between the two (unmarked by
    someone else), goes back to inserting. ``TransactionConflict`` (two
    transactions on the same items at once) and throttling are retried with a
    short backoff.

    Raises:
        NotFoundError: If the exam, the event or the requirement was deleted.
        ValidationError: If the event was closed or the item moved to another
            belt meanwhile.
        ConflictError: If the exam was decided meanwhile (RN010) or the
            transaction kept conflicting after every retry.
        ServiceUnavailableError: If it kept being throttled after every retry,
            or the re-read after a refused condition kept throttling.
    """
    create = True
    last_error: DomainError = ConflictError(MSG_MARK_TRY_AGAIN)
    for attempt in range(_MAX_ATTEMPTS):
        items = _create_items(exam, answer) if create else _replace_items(exam, answer)
        try:
            _transact(items)
            return
        except ClientError as exc:
            reasons = _cancellation_reasons(exc)
            error = _guard_error(exam, reasons)
            if error is not None:
                raise error from exc
            if _failed(reasons, _CHECK_REQUIREMENT):
                raise _requirement_error(answer.requirement_id) from exc
            if _failed(reasons, _WRITE_ANSWER):
                create = not create
                continue
            retry_error = _retry_error(reasons)
            if retry_error is None:
                raise
            last_error = retry_error
            if attempt + 1 < _MAX_ATTEMPTS:
                _backoff(attempt, retry_error)
    raise last_error


def delete_answer(exam: Exam, requirement_id: str) -> bool:
    """Unmark an item, back to "not marked", with the same locks as marking.

    Returns:
        True if an answer was deleted, False if the item was not marked.

    Raises:
        NotFoundError: If the exam or the event was deleted meanwhile.
        ValidationError: If the event was closed meanwhile.
        ConflictError: If the exam was decided meanwhile (RN010) or the
            transaction kept conflicting after every retry.
        ServiceUnavailableError: If it kept being throttled after every retry,
            or the re-read after a refused condition kept throttling.
    """
    last_error: DomainError = ConflictError(MSG_MARK_TRY_AGAIN)
    for attempt in range(_MAX_ATTEMPTS):
        try:
            _transact(_delete_items(exam, requirement_id))
            return True
        except ClientError as exc:
            reasons = _cancellation_reasons(exc)
            error = _guard_error(exam, reasons)
            if error is not None:
                raise error from exc
            if _failed(reasons, _WRITE_ANSWER):
                return False
            if _failed(reasons, _CHECK_REQUIREMENT):
                raise NotFoundError(MSG_REQUIREMENT_NOT_FOUND) from exc
            retry_error = _retry_error(reasons)
            if retry_error is None:
                raise
            last_error = retry_error
            if attempt + 1 < _MAX_ATTEMPTS:
                _backoff(attempt, retry_error)
    raise last_error


# --- Answers of a removed exam (RN020, #199) ---------------------------------

# Partition of ``Answers`` with one pending removal per removed exam whose
# answers may still exist (sort key: the exam's id). Exam ids are UUIDs, so no
# exam ever reads it as its answers.
REMOVALS_PARTITION = "#exam-removals"
# Name of the cleanup function, set by SAM on the function of the removal route.
CLEANUP_FUNCTION_ENV = "EXAM_REMOVAL_CLEANUP_FUNCTION"
# Order of the items in the transaction of ``discard_answer``.
_DISCARD_ANSWER, _DISCOUNT_REQUIREMENT = range(2)


@dataclass(frozen=True)
class PendingRemoval:
    """A removed exam whose answers are still to be deleted (RN020).

    Attributes:
        exam_id: The removed exam's id (the partition of its answers).
        event_id: Its event, for the log.
        student_id: Its student, for the log.
        removed_by: ``sub`` of the examiner who removed the attendance.
        removed_at: When (UTC, ISO 8601).
    """

    exam_id: str
    event_id: str
    student_id: str
    removed_by: str
    removed_at: str


class AnswerDiscard(StrEnum):
    """What ``discard_answer`` did with one answer of a removed exam."""

    DISCARDED = "DISCARDED"  # deleted, and 1 subtracted from the item's answer_count
    GONE = "GONE"  # already deleted (another run of the cleanup)
    UNCOUNTED = "UNCOUNTED"  # deleted; the item was gone or its counter already 0


def pending_removal_put(exam: Exam, removed_by: str, removed_at: str) -> dict[str, Any]:
    """Return the ``Put`` of the exam's pending removal, for the removal transaction.

    Written in the same transaction that deletes the exam
    (``repository.exams.remove_exam``), so an exam is never gone with its
    answers left and nothing saying so.
    """
    return {
        "Put": {
            "TableName": table(ANSWERS_TABLE_ENV).name,
            "Item": {
                "exam_id": REMOVALS_PARTITION,
                "requirement_id": exam.id,
                "event_id": exam.event_id,
                "student_id": exam.student_id,
                "removed_by": removed_by,
                "removed_at": removed_at,
            },
        }
    }


def start_cleanup(exam_id: str) -> bool:
    """Start, in the background, the deletion of the answers of a removed exam (RN020).

    Asynchronous ``Invoke`` of the cleanup function (``repository.background``)
    with ``{"exam_id": exam_id}``; Lambda retries a failed run twice.

    Returns:
        False if it could not be queued (the error is logged). The pending
        removal stays, and the run of the next removal (or one started by
        hand) cleans it up: see ``handlers.exam_removal_cleanup``.
    """
    return background.start(
        CLEANUP_FUNCTION_ENV, {"exam_id": exam_id}, f"cleanup of the answers of exam {exam_id}"
    )


def start_cleanup_many(exam_ids: Sequence[str]) -> bool:
    """Start one background run that deletes the answers of several removed exams (RN020, #211).

    For a request that removes several attendances at once (closing an event
    removing its attendances): one asynchronous ``Invoke`` with
    ``{"exam_ids": [...]}`` (repeated ids once, in order), so the exams are
    cleaned one after the other at the pace of the cleanup, instead of one
    run per exam in parallel, which would take the write capacity of
    ``Answers`` from the marking in dev. Failure is handled as in
    ``start_cleanup``. An empty list starts nothing.

    Returns:
        False if it could not be queued (the error is logged); the pending
        removals stay for the next run. True if it was queued, or if there
        was nothing to clean.
    """
    unique = list(dict.fromkeys(exam_ids))
    if not unique:
        return True
    return background.start(
        CLEANUP_FUNCTION_ENV,
        {"exam_ids": unique},
        f"cleanup of the answers of {len(unique)} exams ({', '.join(unique)})",
    )


def list_pending_removals() -> list[PendingRemoval]:
    """Return every pending removal, oldest first (strongly consistent, every page).

    Raises:
        ServiceUnavailableError: If the table kept throttling.
    """
    items = paginate(
        table(ANSWERS_TABLE_ENV).query,
        KeyConditionExpression=Key("exam_id").eq(REMOVALS_PARTITION),
        ConsistentRead=True,
    )
    removals = [
        PendingRemoval(
            exam_id=item["requirement_id"],
            event_id=item.get("event_id", ""),
            student_id=item.get("student_id", ""),
            removed_by=item.get("removed_by", ""),
            removed_at=item.get("removed_at", ""),
        )
        for item in items
    ]
    return sorted(removals, key=lambda removal: (removal.removed_at, removal.exam_id))


def list_answer_ids(exam_id: str) -> list[str]:
    """Return the ``requirement_id`` of every answer of the exam (strongly consistent, every page).

    Raises:
        ServiceUnavailableError: If the table kept throttling.
    """
    items = paginate(
        table(ANSWERS_TABLE_ENV).query,
        KeyConditionExpression=Key("exam_id").eq(exam_id),
        ProjectionExpression="requirement_id",
        ConsistentRead=True,
    )
    return [item["requirement_id"] for item in items]


def _discard_items(exam_id: str, requirement_id: str) -> list[dict[str, Any]]:
    """The answer's ``Delete`` and its -1 on ``answer_count``, in ``_DISCARD_ANSWER`` order."""
    return [
        {
            "Delete": {
                "TableName": table(ANSWERS_TABLE_ENV).name,
                "Key": {"exam_id": exam_id, "requirement_id": requirement_id},
                "ConditionExpression": "attribute_exists(exam_id)",
            }
        },
        {
            "Update": {
                "TableName": table(REQUIREMENTS_TABLE_ENV).name,
                "Key": {"id": requirement_id},
                "UpdateExpression": f"ADD {ANSWER_COUNT} :minus_one",
                # Never creates an item and never goes below zero.
                "ConditionExpression": f"attribute_exists(id) AND {ANSWER_COUNT} > :zero",
                "ExpressionAttributeValues": {":minus_one": -1, ":zero": 0},
            }
        },
    ]


def _delete_uncounted(
    exam_id: str,
    requirement_id: str,
    *,
    deadline: float | None,
    sleep: Callable[[float], None],
    clock: Callable[[], float],
) -> AnswerDiscard:
    """Delete an answer whose item is gone or whose counter is already 0 (only with odd data)."""
    try:
        retry_throttled(
            lambda: table(ANSWERS_TABLE_ENV).delete_item(
                Key={"exam_id": exam_id, "requirement_id": requirement_id},
                ConditionExpression="attribute_exists(exam_id)",
            ),
            f"deleting answer {requirement_id!r} of removed exam {exam_id!r}",
            deadline=deadline,
            sleep=sleep,
            clock=clock,
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return AnswerDiscard.GONE
    logger.warning(
        "Answer %s of removed exam %s deleted without discounting answer_count "
        "(item missing or counter already 0)",
        requirement_id,
        exam_id,
    )
    return AnswerDiscard.UNCOUNTED


def discard_answer(
    exam_id: str,
    requirement_id: str,
    *,
    deadline: float | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> AnswerDiscard:
    """Delete one answer of a removed exam and subtract it from ``answer_count`` (RN020).

    One transaction: the ``Delete`` of the answer (only if it still exists)
    and the ``ADD answer_count -1`` of its requirement (only if the item
    exists and the counter is above zero). Idempotent: if another run already
    deleted the answer, the transaction is refused and nothing is
    discounted again (``GONE``). If only the requirement's condition fails
    (the item is gone, or its counter is already 0: data the API never
    writes), the answer is deleted alone (``UNCOUNTED``), so the counter
    never goes negative. ``TransactionConflict`` and throttling, inside the
    transaction or of the whole call, are retried with exponential backoff
    and full jitter until ``deadline``.

    Raises:
        DeadlineExceededError: Still conflicting or throttled when the
            deadline passed (nothing of this answer was written).
        ClientError: Any other DynamoDB error, unchanged.
    """
    items = _discard_items(exam_id, requirement_id)
    attempt = 0
    while True:
        if deadline is not None and clock() >= deadline:
            raise DeadlineExceededError(f"Deadline passed before discarding {requirement_id!r}")
        try:
            _transact(items)
            return AnswerDiscard.DISCARDED
        except ClientError as exc:
            code = exc.response["Error"]["Code"]
            if code == _CANCELLED:
                reasons = [
                    reason.get("Code") for reason in exc.response.get("CancellationReasons", [])
                ]
                if _failed(reasons, _DISCARD_ANSWER):
                    return AnswerDiscard.GONE
                if _failed(reasons, _DISCOUNT_REQUIREMENT):
                    return _delete_uncounted(
                        exam_id, requirement_id, deadline=deadline, sleep=sleep, clock=clock
                    )
                if not (_THROTTLED_REASONS.intersection(reasons) or _CONFLICT in reasons):
                    raise
            elif code not in RETRYABLE_WRITE_ERRORS:
                raise
        delay = random.uniform(0, min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * 2**attempt))
        if deadline is not None and clock() + delay >= deadline:
            raise DeadlineExceededError(f"Conflict or throttling on {requirement_id!r}")
        attempt += 1
        logger.info("Discard of answer %s of exam %s, retry %d", requirement_id, exam_id, attempt)
        sleep(delay)


def finish_removal(
    exam_id: str,
    *,
    deadline: float | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> None:
    """Delete the exam's pending removal, once none of its answers is left (RN020).

    Deleting one already deleted (another run finished first) is no error.

    Raises:
        DeadlineExceededError: Still throttled when the deadline passed.
    """
    retry_throttled(
        lambda: table(ANSWERS_TABLE_ENV).delete_item(
            Key={"exam_id": REMOVALS_PARTITION, "requirement_id": exam_id}
        ),
        f"deleting the pending removal of exam {exam_id!r}",
        deadline=deadline,
        sleep=sleep,
        clock=clock,
    )
