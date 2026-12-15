"""DynamoDB table access; table names come from environment variables set by SAM."""

import logging
import os
import random
import time
from collections.abc import Callable, Iterable, Iterator, Sequence
from functools import lru_cache
from typing import Any

import boto3
from botocore.exceptions import ClientError

from domain.errors import MSG_SERVICE_BUSY, ChangeInProgressError, ServiceUnavailableError
from repository.client_retries import retry_config

logger = logging.getLogger(__name__)

BELTS_TABLE_ENV = "BELTS_TABLE"
STUDENTS_TABLE_ENV = "STUDENTS_TABLE"
EXAMS_TABLE_ENV = "EXAMS_TABLE"
REQUIREMENTS_TABLE_ENV = "REQUIREMENTS_TABLE"
SETTINGS_TABLE_ENV = "SETTINGS_TABLE"
EVENTS_TABLE_ENV = "EVENTS_TABLE"
ANSWERS_TABLE_ENV = "ANSWERS_TABLE"


@lru_cache(maxsize=1)
def _resource() -> Any:
    """Return a cached DynamoDB resource, reused across warm Lambda invocations.

    Its client makes at most 3 attempts per call, about 3 s of backoff in the
    worst case, except in the long functions (``repository.client_retries``, #202).
    """
    return boto3.resource("dynamodb", config=retry_config())


def reset_cache() -> None:
    """Drop the cached resource (used by tests between mocked environments)."""
    _resource.cache_clear()


def table(env_var: str) -> Any:
    """Return the DynamoDB table whose name is in ``env_var``."""
    return _resource().Table(os.environ[env_var])


def paginate(operation: Any, **kwargs: Any) -> Iterator[dict[str, Any]]:
    """Yield every item of a scan or query, following ``LastEvaluatedKey``.

    Args:
        operation: ``table.scan`` or ``table.query``.
        **kwargs: Arguments forwarded to the operation.

    Raises:
        ServiceUnavailableError: If a page kept throttling after botocore's retries (503).
        ClientError: Any other DynamoDB error, unchanged.
    """
    while True:
        try:
            response = operation(**kwargs)
        except ClientError as exc:
            raise_if_throttled(exc, _describe(operation, kwargs))
            raise
        yield from response.get("Items", [])
        last_key = response.get("LastEvaluatedKey")
        if not last_key:
            return
        kwargs["ExclusiveStartKey"] = last_key


def count_items(operation: Any, **kwargs: Any) -> int:
    """Return how many items a scan or query matches (``Select="COUNT"``), over every page.

    A ``COUNT`` returns no items, but DynamoDB still stops each page at 1 MB
    of data read and returns ``LastEvaluatedKey``: the count of each page is
    summed until there is none. The cost is that of reading the items (their
    size), not of returning them.

    Args:
        operation: ``table.scan`` or ``table.query``.
        **kwargs: Arguments forwarded to the operation (``Select`` is set here).

    Raises:
        ServiceUnavailableError: If a page kept throttling after botocore's retries (503).
        ClientError: Any other DynamoDB error, unchanged.
    """
    kwargs["Select"] = "COUNT"
    total = 0
    while True:
        try:
            response = operation(**kwargs)
        except ClientError as exc:
            raise_if_throttled(exc, _describe(operation, kwargs))
            raise
        total += int(response.get("Count", 0))
        last_key = response.get("LastEvaluatedKey")
        if not last_key:
            return total
        kwargs["ExclusiveStartKey"] = last_key


def _describe(operation: Any, kwargs: dict[str, Any]) -> str:
    """Describe a scan or query for the log, e.g. ``Query on Exams (index by_student)``."""
    name = getattr(operation, "__name__", "operation").capitalize()
    owner = getattr(getattr(operation, "__self__", None), "name", "table")
    index = kwargs.get("IndexName")
    return f"{name} on {owner}" + (f" (index {index})" if index else "")


def replace_fields(item: dict[str, Any], key_names: tuple[str, ...] = ("id",)) -> dict[str, Any]:
    """Build ``update_item`` arguments that rewrite only the model's attributes.

    Unlike ``put_item``, attributes kept by other writers (for example the
    ``exam_count`` counter) survive. Attributes whose value is None are removed.

    Args:
        item: Every attribute of the model, keys included.
        key_names: Key attributes, left out of the expression.

    Returns:
        ``Key``, ``UpdateExpression``, ``ExpressionAttributeNames`` and
        ``ExpressionAttributeValues``; the caller may add a condition.
    """
    names: dict[str, str] = {}
    values: dict[str, Any] = {}
    sets: list[str] = []
    removes: list[str] = []
    for index, (attribute, value) in enumerate(item.items()):
        if attribute in key_names:
            continue
        names[f"#f{index}"] = attribute
        if value is None:
            removes.append(f"#f{index}")
        else:
            values[f":f{index}"] = value
            sets.append(f"#f{index} = :f{index}")
    expression = "SET " + ", ".join(sets)
    if removes:
        expression += " REMOVE " + ", ".join(removes)
    return {
        "Key": {name: item[name] for name in key_names},
        "UpdateExpression": expression,
        "ExpressionAttributeNames": names,
        "ExpressionAttributeValues": values,
    }


# Exams counter kept on events and students: +1 by the attendance transaction,
# -1 by the removal of the attendance (RN020, #199), never below zero. Items
# without the attribute count as zero.
EXAM_COUNT = "exam_count"
NO_EXAMS_CONDITION = f"attribute_not_exists({EXAM_COUNT}) OR {EXAM_COUNT} = :zero"


def fails_no_exams_condition(exam_count: Any, *, present: bool) -> bool:
    """Whether ``NO_EXAMS_CONDITION`` (with ``:zero`` = 0) fails on a stored ``exam_count``.

    Its exact mirror, in Python: absent passes, present passes only when it
    equals 0. The counter is always a Number (written only by ``ADD`` and by
    ``SET`` of numbers), so ``!= 0`` is the comparison DynamoDB makes.

    Args:
        exam_count: The stored value (ignored when not ``present``).
        present: Whether the item has the attribute.
    """
    return present and exam_count != 0


def item_has_exams(item: dict[str, Any]) -> bool:
    """Whether the stored ``item`` has exams for ``NO_EXAMS_CONDITION``: the write would fail.

    The read-only ``has_exams`` of the event (#144, step 4d-1) is this value:
    a change of profile is accepted by the condition exactly when it is False.
    """
    return fails_no_exams_condition(item.get(EXAM_COUNT), present=EXAM_COUNT in item)


# How many attendances were removed from the event (RN020, #199): +1 by every
# removal, never decreases. ``exam_count`` alone can come back to a value
# already read (a removal and an attendance between the read and the write,
# ABA), so the closing of an event is conditioned on both (RN016,
# ``repository.events.close_event``). Events without it had no removal.
EXAM_REMOVALS = "exam_removals"

# Id of the student's exam in progress, set by the attendance transaction only
# while absent (one exam in progress per student, RN005) and removed by the
# decision transaction (RN008) or by the removal of the attendance (RN020).
# Not a model field: ``replace_fields`` keeps it.
# Exams confirmed before it existed (dev only) have no marker.
EXAM_IN_PROGRESS = "exam_in_progress_id"
# Id of the event of that exam, written and removed with the marker since #198,
# so the student list and the refused attendance name the event without a read
# per student. Markers written before #198 (dev only) have only the exam's id.
EXAM_IN_PROGRESS_EVENT = "exam_in_progress_event_id"

# Answers counter kept on requirements by the marking transactions (RN006):
# +1 with the first answer of an (exam, item), -1 when it is unmarked or
# deleted with its removed exam (RN020, never below zero).
ANSWER_COUNT = "answer_count"
NO_ANSWERS_CONDITION = f"attribute_not_exists({ANSWER_COUNT}) OR {ANSWER_COUNT} = :zero"


# Errors DynamoDB returns when a table or GSI runs out of provisioned capacity.
THROTTLING_ERRORS = frozenset(
    {"ProvisionedThroughputExceededException", "ThrottlingException", "RequestLimitExceeded"}
)

# What a single-item write (``PutItem``, ``UpdateItem``, ``DeleteItem``) gets
# while a transaction (an attendance, a marking, a decision...) holds the same
# item; it lasts as long as that transaction, and botocore does not retry it.
TRANSACTION_CONFLICT = "TransactionConflictException"

# Errors ``retry_throttled`` repeats: throttling plus ``TRANSACTION_CONFLICT``.
# Kept apart from ``THROTTLING_ERRORS``, which maps to 503 in HTTP.
RETRYABLE_WRITE_ERRORS = THROTTLING_ERRORS | {TRANSACTION_CONFLICT}

# Attempts of a single-item write of an API route that meets a transaction
# holding the item (``write_retrying_held``): the first plus up to 3 more,
# waiting 0.05-0.1 s, 0.1-0.2 s and 0.2-0.4 s (at most 0.7 s in all), well
# inside the functions' 10 s timeout, which botocore's own retries of
# throttling (at most ~3 s per call, ``repository.client_retries``) already
# take part of (#200, #202). botocore never retries the conflict itself.
HELD_WRITE_ATTEMPTS = 4
HELD_WRITE_BACKOFF_SECONDS = 0.05


def raise_if_throttled(exc: ClientError, source: str) -> None:
    """Turn throttling that outlasted botocore's retries into a 503; ignore other errors.

    Args:
        exc: Error raised by a DynamoDB call.
        source: What was being accessed, for the log.

    Raises:
        ServiceUnavailableError: If ``exc`` is a throttling error.
    """
    code = exc.response["Error"]["Code"]
    if code in THROTTLING_ERRORS:
        logger.warning("%s throttled after botocore retries: %s", source, code)
        raise ServiceUnavailableError(MSG_SERVICE_BUSY) from exc


def write_retrying_held[T](
    write: Callable[[], T], source: str, *, log: logging.Logger = logger
) -> T:
    """Run a single-item write of an API route, trying it again while a transaction holds the item.

    ``write`` is the whole call, condition included, so every attempt is the
    same write with the same condition. Only ``TRANSACTION_CONFLICT`` is
    tried again, up to ``HELD_WRITE_ATTEMPTS`` times in all, after short
    waits with jitter (``time.sleep``; about 0.7 s at most, summed). Unlike
    ``retry_throttled`` (deploy-time and background writes, with a
    deadline), throttling is not tried again here: it already outlasted
    botocore's retries and answers 503 at once, as everywhere in the API.

    Args:
        write: The DynamoDB call, without arguments.
        source: What is written, for the log (ids only, never personal data).
        log: Where the conflicts are logged, one INFO line each (default:
            this module's logger).

    Returns:
        What ``write`` returned.

    Raises:
        ChangeInProgressError: If the item was still held after every attempt
            (409 "Outra alteração está em andamento. Tente de novo."); nothing
            was written.
        ServiceUnavailableError: If the write was throttled (503).
        ClientError: Any other error, at once and unchanged;
            ``ConditionalCheckFailedException`` included, so the caller tells
            why its condition failed (also when it fails on a new attempt).
    """
    for attempt in range(1, HELD_WRITE_ATTEMPTS + 1):
        try:
            return write()
        except ClientError as exc:
            if exc.response["Error"]["Code"] != TRANSACTION_CONFLICT:
                raise_if_throttled(exc, source)
                raise
            log.info("%s met a transaction; attempt %d", source, attempt)
            if attempt == HELD_WRITE_ATTEMPTS:
                raise ChangeInProgressError() from exc
        time.sleep(HELD_WRITE_BACKOFF_SECONDS * 2 ** (attempt - 1) * (1 + random.random()))
    raise AssertionError("unreachable")  # pragma: no cover


def get_item_or_busy(target: Any, key: dict[str, Any], **options: Any) -> dict[str, Any] | None:
    """Read one item by key from the ``target`` table, turning persistent throttling into a 503.

    Extra ``options`` (e.g. ``ProjectionExpression``) go to ``get_item`` as given.

    Raises:
        ServiceUnavailableError: If the table kept throttling.
        ClientError: Any other DynamoDB error, unchanged.
    """
    try:
        return target.get_item(Key=key, **options).get("Item")
    except ClientError as exc:
        raise_if_throttled(exc, f"GetItem on {getattr(target, 'name', 'table')}")
        raise


BATCH_GET_LIMIT = 100
# Calls per block of keys in ``batch_get``: the first plus up to 3 retries of
# the unprocessed keys, waiting 0.05-0.1 s, 0.1-0.2 s and 0.2-0.4 s (at most
# 0.7 s in all), well inside the functions' 10 s timeout.
BATCH_GET_ATTEMPTS = 4
BATCH_GET_BACKOFF_SECONDS = 0.05


def batch_get(
    target: Any,
    keys: Iterable[dict[str, Any]],
    *,
    attributes: Sequence[str] | None = None,
    consistent: bool = False,
) -> list[dict[str, Any]]:
    """Read items by key from the ``target`` table with ``BatchGetItem``.

    Eventually consistent unless ``consistent``, 100 keys per call; missing
    keys are left out of the result, in no particular order. Keys that
    DynamoDB returns as unprocessed (part of the batch ran out of capacity)
    are asked again with a short exponential backoff and jitter, as AWS
    recommends.

    Args:
        target: DynamoDB ``Table`` resource.
        keys: Distinct keys (``BatchGetItem`` refuses a repeated key).
        attributes: Top-level attributes to read (``ProjectionExpression``,
            with every name escaped); None reads whole items.
        consistent: Read with ``ConsistentRead=True`` (1 RCU per 4 KB of each
            item instead of 0.5), on every call, the retries of the
            unprocessed keys included: the closing of an event that removes
            its attendances plans each student's write on it (#211).

    Raises:
        ServiceUnavailableError: If the whole call kept throttling after
            botocore's retries, or keys were still unprocessed after
            ``BATCH_GET_ATTEMPTS`` calls (503).
        ClientError: Any other DynamoDB error, unchanged.
    """
    keys = list(keys)
    client = target.meta.client
    options: dict[str, Any] = {}
    if attributes:
        names = {f"#p{index}": attribute for index, attribute in enumerate(attributes)}
        options = {"ProjectionExpression": ", ".join(names), "ExpressionAttributeNames": names}
    if consistent:
        options["ConsistentRead"] = True
    items: list[dict[str, Any]] = []
    for start in range(0, len(keys), BATCH_GET_LIMIT):
        # DynamoDB echoes the projection in ``UnprocessedKeys``, so retries keep it.
        request: dict[str, Any] = {
            target.name: {"Keys": keys[start : start + BATCH_GET_LIMIT], **options}
        }
        for attempt in range(BATCH_GET_ATTEMPTS):
            if attempt:
                time.sleep(BATCH_GET_BACKOFF_SECONDS * 2 ** (attempt - 1) * (1 + random.random()))
            try:
                response = client.batch_get_item(RequestItems=request)
            except ClientError as exc:
                raise_if_throttled(exc, f"BatchGetItem on {target.name}")
                raise
            items.extend(response.get("Responses", {}).get(target.name, []))
            request = response.get("UnprocessedKeys") or {}
            if not request:
                break
            if consistent:
                # DynamoDB echoes ConsistentRead too; kept even if an answer did not.
                request = {
                    name: {**entry, "ConsistentRead": True} for name, entry in request.items()
                }
        if request:
            logger.warning(
                "BatchGetItem on %s still had unprocessed keys after %d calls",
                target.name,
                BATCH_GET_ATTEMPTS,
            )
            raise ServiceUnavailableError(MSG_SERVICE_BUSY)
    return items


BACKOFF_BASE_SECONDS = 0.1
BACKOFF_CAP_SECONDS = 5.0


class DeadlineExceededError(Exception):
    """The write did not finish before the caller's deadline."""


def retry_throttled[T](
    call: Callable[[], T],
    label: str,
    *,
    deadline: float | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> T:
    """Run a DynamoDB call, retrying passing errors with backoff until it succeeds or the deadline.

    Throttling (low provisioned capacity on the table or on a GSI) and
    ``TransactionConflictException`` (the item is inside a transaction in
    progress, such as a marking) are retried (``RETRYABLE_WRITE_ERRORS``)
    with exponential backoff and full jitter, and so is a
    ``ServiceUnavailableError``: a repository read (``paginate``,
    ``get_item_or_busy``) that already turned persistent throttling into the
    503 of the API. Botocore's own retries run first, inside each attempt:
    up to ~25 s per call in the functions that use this (legacy mode, kept by
    ``CLIENT_RETRIES=legacy`` in the template; ``repository.client_retries``,
    #202), so callers should keep that much slack after the deadline. Any
    other error is raised at once. Only deploy-time writes (seeds, profile
    migration) and the background jobs (copy and deletion of a requirement
    profile, cleanup of removed exams) use it; the API routes, with at most
    3 botocore attempts per call (~3 s), answer 503 to throttling instead,
    and try a transaction conflict again only a few times
    (``write_retrying_held``).

    Args:
        call: The DynamoDB call, without arguments.
        label: What the call does, for the log and the deadline error.
        deadline: ``clock()`` value after which no new attempt starts; None waits forever.
        sleep: Injected for tests.
        clock: Injected for tests.

    Returns:
        What ``call`` returned.

    Raises:
        DeadlineExceededError: Still throttled or in conflict when the deadline passed.
        ClientError: Any error not in ``RETRYABLE_WRITE_ERRORS``, unchanged.
    """
    attempt = 0
    while True:
        if deadline is not None and clock() >= deadline:
            raise DeadlineExceededError(f"Deadline passed before {label}")
        try:
            return call()
        except ClientError as exc:
            code = exc.response["Error"]["Code"]
            if code not in RETRYABLE_WRITE_ERRORS:
                raise
        except ServiceUnavailableError:
            code = "ServiceUnavailableError"
        delay = random.uniform(0, min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * 2**attempt))
        if deadline is not None and clock() + delay >= deadline:
            raise DeadlineExceededError(f"{code} on {label} until the deadline")
        attempt += 1
        logger.info("%s on %s, retry %d in %.2fs", code, label, attempt, delay)
        sleep(delay)


def put_if_absent(
    target: Any,
    item: dict[str, Any],
    *,
    deadline: float | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> bool:
    """Insert ``item`` only if its ``id`` does not exist, retrying on throttling.

    Throttling and transaction conflicts are retried as in ``retry_throttled``,
    until the write succeeds or the deadline passes.

    Args:
        target: DynamoDB ``Table`` resource.
        item: Item with an ``id`` attribute.
        deadline: ``clock()`` value after which no new attempt starts; None waits forever.
        sleep: Injected for tests.
        clock: Injected for tests.

    Returns:
        True if the item was inserted, False if it already existed.

    Raises:
        DeadlineExceededError: Still throttled when the deadline passed.
    """
    try:
        retry_throttled(
            lambda: target.put_item(Item=item, ConditionExpression="attribute_not_exists(id)"),
            f"writing {item.get('id')!r}",
            deadline=deadline,
            sleep=sleep,
            clock=clock,
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return False
        raise
    return True
