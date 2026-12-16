"""Background deletion of the answers of removed exams (RN020, #199).

Invoked asynchronously (``InvocationType=Event``) right after the transaction
that deleted an exam, freed its student and wrote the exam's *pending
removal* (``repository.answers``); no API route reaches it. The event names
the exams removed by that request:

- ``{"exam_id": "<id>"}``: one exam, from ``DELETE
  /events/{id}/exams/{student_id}`` (``answer_repo.start_cleanup``);
- ``{"exam_ids": ["<id>", ...]}``: several exams removed at once, in one run
  instead of one run per exam (``answer_repo.start_cleanup_many``, #211): a
  non-empty list of non-empty texts;
- neither (``{}``): a run started by hand, for every pending removal.

Any other event (both keys, an id that is not a non-empty text, an empty
list) is refused with ``INVALID_EVENT``, without reading anything. A run:

1. reads the pending removals (one strongly consistent query);
2. takes those of the exams of the event and every other one at least
   ``STALE_AFTER_SECONDS`` old (its own run never started, or gave up);
   started by hand, every pending removal;
3. for each, reads the ids of the exam's answers (strongly consistent) and
   deletes them one by one with ``discard_answer`` (the answer and its -1 on
   the requirement's ``answer_count``, in one transaction), at most
   ``REMOVED_ANSWERS_PER_SECOND`` per second, so that in dev the cleanup
   leaves write capacity of ``Answers`` to the marking; reads again until a
   read finds none, and only then deletes the pending removal.

From the removal's commit on, no answer of the exam is written any more
(every marking checks the exam in its own transaction), so a read that finds
none is final.

Idempotent and resumable: a run that stops (deadline, error, the Lambda
killed) leaves the answers it deleted deleted and discounted, and the pending
removal in place; the next run deletes what is left, and an answer already
deleted is never discounted again. The next run is Lambda's automatic retry
of a failed asynchronous invocation (up to 2, ``EventInvokeConfig``), the run
started by the next removal of any attendance (it takes the stale ones), or a
run started by hand (see "Remoção de presença" in ``backend/README.md``).
Throttled reads and writes are retried with backoff; the run stops
``SAFETY_MARGIN_SECONDS`` before the Lambda timeout and fails, so Lambda
retries it.
"""

import logging
import os
import time
from collections import Counter
from collections.abc import Callable, Iterable
from datetime import datetime, timedelta
from typing import Any

from domain import dates
from repository import answers as answer_repo
from repository.answers import AnswerDiscard, PendingRemoval
from repository.tables import DeadlineExceededError, retry_throttled

logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)

# Time kept after the deadline for botocore's internal retries (~25 s, legacy
# mode, kept by CLIENT_RETRIES=legacy in infra/template.yaml, #202) and the
# last writes, as in the background jobs of the requirement profiles.
SAFETY_MARGIN_SECONDS = 60
ITEMS_PER_SECOND_ENV = "REMOVED_ANSWERS_PER_SECOND"
DEFAULT_ITEMS_PER_SECOND = 0.5
# A pending removal this old has no run of its own any more: the run of any
# other removal takes it. Longer than a run of the biggest exam in dev (139
# answers at 0.5 per second, under 5 minutes), so two runs rarely overlap;
# when they do, nothing is discounted twice.
STALE_AFTER_SECONDS = 15 * 60
# Reads of the answers of one exam per run: the second one finds none.
MAX_PASSES = 3

Outcome = dict[str, Any]


def _items_per_second() -> float:
    """Return the pace from ``REMOVED_ANSWERS_PER_SECOND`` (default 0.5; invalid values too)."""
    try:
        value = float(os.environ.get(ITEMS_PER_SECOND_ENV) or DEFAULT_ITEMS_PER_SECOND)
    except ValueError:
        return DEFAULT_ITEMS_PER_SECOND
    return value if value > 0 else DEFAULT_ITEMS_PER_SECOND


def _is_stale(removal: PendingRemoval, now_iso: str) -> bool:
    """Whether the pending removal is ``STALE_AFTER_SECONDS`` old or more (unreadable: yes)."""
    try:
        age = datetime.fromisoformat(now_iso) - datetime.fromisoformat(removal.removed_at)
    except (TypeError, ValueError):
        return True
    return age >= timedelta(seconds=STALE_AFTER_SECONDS)


def clean_removed_exams(
    exam_ids: str | Iterable[str] | None,
    *,
    now_iso: str,
    deadline: float | None = None,
    items_per_second: float | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> Outcome:
    """Delete the answers of removed exams and then their pending removals (RN020).

    Args:
        exam_ids: The exam (a text) or the exams (texts) removed by the
            request that started the run; their pending removals and the
            stale ones are taken, in the order of the pending removals
            (oldest first). None takes every pending removal (a run started
            by hand).
        now_iso: Current UTC timestamp, to tell the stale pending removals.
        deadline: ``clock()`` value after which no new read or write starts
            (``DeadlineExceededError``); None runs to the end.
        items_per_second: Pace of the deletes; None reads ``REMOVED_ANSWERS_PER_SECOND``.
        sleep: Injected for tests.
        clock: Injected for tests.

    Returns:
        ``outcome`` (``DONE``, or ``BLOCKED`` when some exam still had
        answers after ``MAX_PASSES`` reads: its pending removal is kept),
        ``exams`` (pending removals finished by this run) and the count of
        each ``AnswerDiscard`` (``discarded``, ``gone``, ``uncounted``).

    Raises:
        DeadlineExceededError: The deadline passed before the end (what was
            deleted stays deleted and discounted; the next run goes on).
    """
    interval = 1 / (items_per_second or _items_per_second())

    def read[T](call: Callable[[], T], label: str) -> T:
        return retry_throttled(call, label, deadline=deadline, sleep=sleep, clock=clock)

    def wait(seconds: float) -> None:
        if seconds <= 0:
            return
        if deadline is not None and clock() + seconds >= deadline:
            raise DeadlineExceededError("Deadline passed while deleting answers")
        sleep(seconds)

    wanted = None
    if exam_ids is not None:
        wanted = frozenset((exam_ids,) if isinstance(exam_ids, str) else exam_ids)
    pending = read(answer_repo.list_pending_removals, "reading the pending removals")
    chosen = [
        removal
        for removal in pending
        if wanted is None or removal.exam_id in wanted or _is_stale(removal, now_iso)
    ]
    results: Counter[AnswerDiscard] = Counter()
    finished = 0
    blocked = 0
    next_delete_at = clock()
    try:
        for removal in chosen:
            for _ in range(MAX_PASSES):
                ids = read(
                    lambda removed=removal.exam_id: answer_repo.list_answer_ids(removed),
                    f"reading the answers of removed exam {removal.exam_id!r}",
                )
                if not ids:
                    break
                for requirement_id in ids:
                    wait(next_delete_at - clock())
                    results[
                        answer_repo.discard_answer(
                            removal.exam_id,
                            requirement_id,
                            deadline=deadline,
                            sleep=sleep,
                            clock=clock,
                        )
                    ] += 1
                    next_delete_at = max(next_delete_at + interval, clock())
            else:
                logger.error(
                    "Answers of removed exam %s still found after %d reads; pending removal kept",
                    removal.exam_id,
                    MAX_PASSES,
                )
                blocked += 1
                continue
            answer_repo.finish_removal(removal.exam_id, deadline=deadline, sleep=sleep, clock=clock)
            finished += 1
            logger.info(
                "Answers of removed exam %s (event %s, student %s) deleted",
                removal.exam_id,
                removal.event_id,
                removal.student_id,
            )
    except DeadlineExceededError:
        logger.warning(
            "Cleanup of removed exams stopped at the deadline: %d answers deleted",
            results[AnswerDiscard.DISCARDED] + results[AnswerDiscard.UNCOUNTED],
        )
        raise
    outcome: Outcome = {
        "outcome": "BLOCKED" if blocked else "DONE",
        "exams": finished,
        "discarded": results[AnswerDiscard.DISCARDED],
        "gone": results[AnswerDiscard.GONE],
        "uncounted": results[AnswerDiscard.UNCOUNTED],
    }
    logger.info("Cleanup of removed exams: %s", outcome)
    return outcome


def _deadline(context: Any) -> float | None:
    """Return the monotonic time at which the run must stop, from the Lambda context."""
    remaining_ms = getattr(context, "get_remaining_time_in_millis", None)
    if remaining_ms is None:
        return None
    return time.monotonic() + remaining_ms() / 1000 - SAFETY_MARGIN_SECONDS


class _InvalidEventError(ValueError):
    """The event has none of the accepted forms."""


def _is_exam_id(value: Any) -> bool:
    return isinstance(value, str) and bool(value)


def _requested_exam_ids(event: Any) -> tuple[str, ...] | None:
    """Return the exams the run was started for; None for every pending removal.

    ``{"exam_ids": [...]}`` (a non-empty list of non-empty texts, without
    ``exam_id``) or ``{"exam_id": "..."}`` (a non-empty text); neither key,
    ``exam_id`` null, or an event that is not an object: a run by hand, as
    before ``exam_ids`` existed.

    Raises:
        _InvalidEventError: Any other form.
    """
    if not isinstance(event, dict):
        return None
    if "exam_ids" in event:
        exam_ids = event["exam_ids"]
        if (
            "exam_id" in event
            or not isinstance(exam_ids, list)
            or not exam_ids
            or not all(_is_exam_id(exam_id) for exam_id in exam_ids)
        ):
            raise _InvalidEventError
        return tuple(exam_ids)
    exam_id = event.get("exam_id")
    if exam_id is None:
        return None
    if not _is_exam_id(exam_id):
        raise _InvalidEventError
    return (exam_id,)


def handler(event: Any, context: Any) -> Outcome:
    """Run the cleanup for ``event["exam_id"]`` or ``event["exam_ids"]`` (neither: every one).

    An invalid event answers ``INVALID_EVENT`` and is not retried (retrying
    would not make it valid). An error makes Lambda retry the invocation.
    """
    try:
        exam_ids = _requested_exam_ids(event)
    except _InvalidEventError:
        logger.error("Cleanup of removed exams invoked with an invalid event: %r", event)
        return {"outcome": "INVALID_EVENT"}
    return clean_removed_exams(exam_ids, now_iso=dates.utc_now_iso(), deadline=_deadline(context))
