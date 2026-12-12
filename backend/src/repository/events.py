"""Persistence of exam events in the ``Events`` table (PK ``id``).

An event holds the id of its requirement profile (``profile_id``; absent on
events stored before the profiles existed, read as the main profile). Two
rules are kept by the writes themselves, not by an earlier read (#144):

- **The profile changes only while the event has no exams.** The write that
  changes ``profile_id`` (``change_event_profile``, or
  ``change_event_profile_and_status`` when the status changes too) is
  conditioned on the ``exam_count`` kept by the attendance transaction, like
  the delete. Every other edit (``save_event``, ``save_open_event``,
  ``save_closed_event``, ``close_event``) does not write ``profile_id`` at
  all, so a slow edit of the name never brings an old profile back.
- **An event never starts using a stored profile that is missing or not
  ready.** The write that makes an event use a profile other than the main
  one (creation or change) is a transaction with a ``ConditionCheck`` on the
  profiles item of ``Settings``: ``profiles.<id>.status`` is ``READY`` at the
  instant the event is written. So whoever takes a profile out of ``READY``
  first (a conditional write on the same item) and reads the events
  afterwards finds every event that uses it: no event can be written with
  that profile after the status changed. The main profile is not stored and
  is never deleted, so an event of the main profile needs no transaction.
- **An open event is closed only without exams in progress** (RN016, #198).
  The handler reads ``exam_count`` and ``exam_removals``
  (``get_exam_counters``) before counting the exams in progress, and the
  closing write (``close_event``) is conditioned on both still being those
  values: an attendance confirmed after the read adds 1 to ``exam_count``
  and a removal of an attendance (RN020, #199) adds 1 to ``exam_removals``,
  each in its own transaction, so the closing is refused and nothing is
  written. ``exam_count`` alone is not enough since removals subtract from
  it: a removal between the read and the count, then an attendance between
  the count and the write, would bring it back to the value read with an
  exam in progress the count never saw (ABA). An edit that keeps a closed event closed
  (``save_closed_event``, renaming an old event) is conditioned on the event
  still being closed: one reopened meanwhile is not closed again by it.
  Both writes retry a few times when a transaction holds the event item
  (``TransactionConflictException``), and report "not written" if it
  persists, so the handler answers 409 instead of 500.
- **An edit that keeps the status writes it only while it is still stored**
  (RN016, #212). The route reads the event at the start of the request; an
  edit that keeps it open (``save_open_event``: renaming) or closed
  (``save_closed_event``, above), with or without a change of profile
  (``change_event_profile``), is conditioned on the stored ``status`` still
  being that one, so an event closed meanwhile (by ``PUT`` or by
  ``POST /events/{id}/close``, #211) is not reopened by a stale edit, and one
  reopened meanwhile is not closed again. The condition is on the status as
  stored, not on what was read (no optimistic lock on ``updated_at``): an
  event closed and reopened meanwhile takes the rename. Only the edits that
  change the status write without it: reopening (``save_event``, or
  ``change_event_profile_and_status``), asked on purpose, and closing
  (``close_event``, ``closing_update_item``, or a change of profile of an
  event without exams). From the routes, ``save_event`` only reopens: it
  never writes ``CLOSED`` and never keeps an event open.
- **A closed event still takes the removal of an attendance** (RN020,
  decision of 2026-12-02, #210). The removal moves both counters in a
  closed event too, so after a reopening the closing still sees every
  removal (``exam_removals``) and the delete sees ``exam_count`` back at
  zero. Its transaction may then hold the item of a closed event, so every
  edit that keeps the profile (``save_event``, which reopens it,
  ``save_open_event``, ``close_event`` and ``save_closed_event``) retries the
  ``TransactionConflictException`` the same way (``_update_retrying_held``,
  with the same condition) and answers 409 "try again" if it persists,
  never 500. The change of profile (``change_event_profile`` and
  ``change_event_profile_and_status``) is not retried: it is only written to
  an event without exams, and the route answers its 409 from the exams it
  sees before the write.
- **Closing removing the attendances in progress** (RN016, RN020, decision
  of 2026-12-02, #211). The event and its counters are read together
  (``get_event_with_counters``), and the event's write is one item
  (``closing_update_item``) of the transaction that also deletes the exams
  (``repository.exams.close_event_removing``), with the same guard as the
  closing above: the event still open and both counters as read.
- **An edit without a name keeps the stored name** (RN016, decision of
  2026-12-11, #221). Every write of ``PUT /events/{id}`` (``save_event``,
  ``save_open_event``, ``save_closed_event``, ``close_event``,
  ``change_event_profile`` and ``change_event_profile_and_status``, by
  ``UpdateItem`` or in the transaction) takes ``keep_name``: the route
  passes it when the body has no ``name``, and the write leaves the
  ``name`` attribute out, as every edit but the change of profile does with
  ``profile_id``. So closing or reopening without the name (only the
  ``status``) keeps a rename by another examiner, even one written
  between the read and the write. The attribute is dropped from the
  arguments, never written as None (``replace_fields`` would remove it).
  ``closing_update_item`` never writes the name.
- **``has_exams`` is computed, never stored** (#144, step 4d-1). Every read
  of an event (``_from_item``) fills it from the item's ``exam_count`` with
  ``item_has_exams``, the exact mirror of ``NO_EXAMS_CONDITION``, the
  condition of the change of profile: True exactly when that write would be
  refused. No read is added and no read projects the item without
  ``exam_count``. Every write takes the event's attributes from
  ``_stored_fields``, which leaves ``has_exams`` out, so the item never holds
  it (an attribute stored by hand is ignored by the read).
"""

import logging
import random
import time
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date
from typing import Any

from botocore.exceptions import ClientError

from domain.errors import (
    MSG_SERVICE_BUSY,
    ConflictError,
    DomainError,
    NotFoundError,
    ServiceUnavailableError,
)
from domain.events import (
    HAS_EXAMS,
    MSG_EVENT_HAS_EXAMS,
    MSG_EVENT_NOT_FOUND,
    MSG_EVENT_PROFILE_LOCKED,
    MSG_EVENT_TRY_AGAIN,
    EventStatus,
    ExamEvent,
    check_profile_usable,
)
from domain.requirement_profiles import MAIN_PROFILE_ID, MSG_PROFILE_NOT_FOUND
from repository import requirement_profiles as profile_repo
from repository.tables import (
    EVENTS_TABLE_ENV,
    EXAM_COUNT,
    EXAM_REMOVALS,
    NO_EXAMS_CONDITION,
    THROTTLING_ERRORS,
    batch_get,
    fails_no_exams_condition,
    get_item_or_busy,
    item_has_exams,
    paginate,
    raise_if_throttled,
    replace_fields,
    table,
)

logger = logging.getLogger(__name__)

_PROFILE_ID = "profile_id"
_NAME = "name"

_MAX_ATTEMPTS = 4
_BACKOFF_SECONDS = 0.05

# Order of the items in the transaction of an event that uses a stored
# profile (CancellationReasons follow it).
_WRITE_EVENT, _CHECK_PROFILE = range(2)

_CANCELLED = "TransactionCanceledException"
_CONDITION_FAILED = "ConditionalCheckFailed"
_CONFLICT = "TransactionConflict"
# What a single-item write gets while a transaction holds the item.
_TRANSACTION_CONFLICT = "TransactionConflictException"
# Cancellation reasons of an item throttled inside the transaction.
_THROTTLED_REASONS = frozenset({"ThrottlingError", "ProvisionedThroughputExceeded"})


def _from_item(item: dict[str, Any]) -> ExamEvent:
    return ExamEvent(
        id=item["id"],
        name=item["name"],
        exam_date=date.fromisoformat(item["exam_date"]),
        status=EventStatus(item["status"]),
        created_at=item["created_at"],
        updated_at=item["updated_at"],
        # Events stored before the profiles existed have no profile: the main one.
        profile_id=item.get(_PROFILE_ID) or MAIN_PROFILE_ID,
        # The lock of the profile, as of this read (#144, step 4d-1); events
        # without ``exam_count`` have no exams, for the condition too.
        has_exams=item_has_exams(item),
    )


def _stored_fields(event: ExamEvent) -> dict[str, Any]:
    """The event's attributes as stored, key included: ``to_dict`` without ``has_exams``.

    ``has_exams`` is computed from ``exam_count`` at every read and never
    written (#144, step 4d-1); every write takes the event from here.
    """
    return {key: value for key, value in event.to_dict().items() if key != HAS_EXAMS}


def get_event(event_id: str) -> ExamEvent | None:
    """Return an event by id, or None (strongly consistent).

    Raises:
        ServiceUnavailableError: If the table kept throttling (503).
    """
    item = get_item_or_busy(table(EVENTS_TABLE_ENV), {"id": event_id}, ConsistentRead=True)
    return _from_item(item) if item else None


def get_events(event_ids: Iterable[str]) -> dict[str, ExamEvent]:
    """Return ``{id: event}`` for the given ids; missing events are left out.

    One ``BatchGetItem`` per 100 ids, eventually consistent: used only to show
    names and dates, which never decide a route's status code (``exam_date``
    never changes after creation).

    Raises:
        ServiceUnavailableError: If the table kept throttling (503).
    """
    keys = [{"id": event_id} for event_id in sorted(set(event_ids))]
    items = batch_get(table(EVENTS_TABLE_ENV), keys)
    return {item["id"]: _from_item(item) for item in items}


def list_all() -> list[ExamEvent]:
    """Return every event (unordered; a few per year)."""
    return [_from_item(item) for item in paginate(table(EVENTS_TABLE_ENV).scan)]


def any_event_uses_profile(profile_id: str) -> bool:
    """Return whether some event, open or closed, uses the stored profile ``profile_id``.

    A strongly consistent ``Scan`` of every page of the table (a few events
    per year), unlike ``list_all``: the deletion of a profile depends on it.
    Run **after** the profile left ``READY``, it finds every event that uses
    the profile, because no event starts using a profile that is not
    ``READY`` (see the module docstring). An event without ``profile_id``
    (or with a blank one) is an event of the main profile and never matches.

    Raises:
        ServiceUnavailableError: If a page kept throttling (503).
    """
    items = paginate(
        table(EVENTS_TABLE_ENV).scan,
        ConsistentRead=True,
        ProjectionExpression="#id, #profile",
        ExpressionAttributeNames={"#id": "id", "#profile": _PROFILE_ID},
    )
    return any(item.get(_PROFILE_ID) == profile_id for item in items)


def create_event(event: ExamEvent) -> None:
    """Insert a new event.

    An event of a profile other than the main one is written in a transaction
    that checks, at the same instant, that the profile exists and is
    ``READY`` (see the module docstring).

    Raises:
        NotFoundError: If the event's profile does not exist (any more).
        ConflictError: If the event's profile is not ready, or the
            transaction kept conflicting after every retry.
        ServiceUnavailableError: If the write kept throttling (503).
    """
    if event.profile_id != MAIN_PROFILE_ID:
        put = {
            "Put": {
                "TableName": table(EVENTS_TABLE_ENV).name,
                "Item": _stored_fields(event),
                "ConditionExpression": "attribute_not_exists(id)",
            }
        }
        _write_with_profile(event, put, "Event creation")
        return
    try:
        table(EVENTS_TABLE_ENV).put_item(
            Item=_stored_fields(event), ConditionExpression="attribute_not_exists(id)"
        )
    except ClientError as exc:
        raise_if_throttled(exc, "PutItem on Events")
        raise


def save_event(event: ExamEvent, *, keep_name: bool = False) -> None:
    """Rewrite an existing event's attributes, keeping its ``exam_count`` and its profile.

    ``profile_id`` is not written (only ``change_event_profile`` writes it):
    an edit that read the event before a concurrent change of profile does
    not undo that change, and an event with exams keeps its profile. With
    ``keep_name``, ``name`` is not written either (#221). There is no
    condition on the stored status, so the routes use it only to reopen a
    closed event (asked on purpose). An edit whose result is ``CLOSED`` goes
    through ``close_event`` (from open, which also checks the exams in
    progress) or ``save_closed_event`` (still closed) instead (RN016, #198),
    and one that keeps an open event open through ``save_open_event``
    (written only while it is still open, #212).

    The counters are not written, so an attendance or a removal of an
    attendance (RN020) in the same instant keeps its own change of them. A
    transaction holding the event item (``TransactionConflictException``:
    an attendance, a marking or, in an open or closed event since #210, a
    removal of an attendance) is retried like the closing
    (``_update_retrying_held``); if it persists, nothing is written and the
    answer is 409 "try again", never 500.

    Args:
        event: The event with the edit applied.
        keep_name: Leave the stored name as it is (an edit without ``name``
            in the body; RN016, #221).

    Raises:
        NotFoundError: If the event was deleted meanwhile.
        ConflictError: If a transaction kept holding the event item after
            every attempt ("Outra alteração está em andamento. Tente de novo.").
        ServiceUnavailableError: If the write kept throttling (503).
    """
    refused = _update_retrying_held(
        event.id,
        _rewrite_arguments(event, keep_name=keep_name),
        "attribute_exists(id)",
        "Event edit",
    )
    if refused is None:
        return
    if refused.response["Error"]["Code"] == "ConditionalCheckFailedException":
        raise NotFoundError(MSG_EVENT_NOT_FOUND) from refused
    raise ConflictError(MSG_EVENT_TRY_AGAIN) from refused


@dataclass(frozen=True)
class ExamCounters:
    """The event's exam counters, as read before the exams in progress are counted.

    Attributes:
        exam_count: ``exam_count`` (None when absent): +1 per attendance, -1
            per removal of an attendance (RN005, RN020).
        exam_removals: ``exam_removals`` (None when absent): +1 per removal
            of an attendance, never decreases (RN020, #199).
    """

    exam_count: int | None
    exam_removals: int | None

    @property
    def has_exams(self) -> bool:
        """Whether the change of profile would be refused with this ``exam_count`` (#144, 4d-1).

        The same mirror of ``NO_EXAMS_CONDITION`` as the ``has_exams`` of a read
        event (``item_has_exams``), with None for the absent attribute.
        """
        return fails_no_exams_condition(self.exam_count, present=self.exam_count is not None)

    def after_closing(self, removed: int) -> "ExamCounters":
        """The counters as ``closing_update_item`` writes them, removing ``removed`` attendances.

        With ``removed`` above zero, ``exam_count`` - ``removed`` (never below
        zero) and ``exam_removals`` + ``removed``, as ``removed`` removals of an
        attendance would (RN020); otherwise unchanged (not written). The
        transaction is conditioned on the counters being ``self``, so after it
        the stored counters are exactly these.
        """
        if removed <= 0:
            return self
        return ExamCounters(
            exam_count=max(0, (self.exam_count or 0) - removed),
            exam_removals=(self.exam_removals or 0) + removed,
        )


def get_exam_counters(event_id: str) -> ExamCounters:
    """Return the event's ``exam_count`` and ``exam_removals`` (None when absent).

    One strongly consistent ``GetItem`` of only those two attributes, so
    both come from the same instant: the values the closing write is
    conditioned on (``close_event``), read **before** the exams in progress
    are counted. A missing event reads as both None; the closing write then
    answers its 404.

    Raises:
        ServiceUnavailableError: If the table kept throttling (503).
    """
    item = (
        get_item_or_busy(
            table(EVENTS_TABLE_ENV),
            {"id": event_id},
            ProjectionExpression="#count, #removals",
            ExpressionAttributeNames={"#count": EXAM_COUNT, "#removals": EXAM_REMOVALS},
            ConsistentRead=True,
        )
        or {}
    )
    return _counters_of(item)


def _counters_of(item: dict[str, Any]) -> ExamCounters:
    """The counters of a stored event item (each None when absent)."""

    def counter(name: str) -> int | None:
        return int(item[name]) if name in item else None

    return ExamCounters(exam_count=counter(EXAM_COUNT), exam_removals=counter(EXAM_REMOVALS))


def get_event_with_counters(event_id: str) -> tuple[ExamEvent, ExamCounters] | None:
    """Return the event and its exam counters from one read, or None if it does not exist.

    One strongly consistent ``GetItem`` of the whole item, so the event (its
    status) and both counters come from the same instant. The closing that
    removes the attendances (#211) reads them **before** the exams of the
    event, and its write is conditioned on the event still being open with
    these counters (``closing_update_item``), as the closing of #198.

    Raises:
        ServiceUnavailableError: If the table kept throttling (503).
    """
    item = get_item_or_busy(table(EVENTS_TABLE_ENV), {"id": event_id}, ConsistentRead=True)
    if not item:
        return None
    return _from_item(item), _counters_of(item)


def closing_update_item(
    event: ExamEvent, counters: ExamCounters, removed: int, now_iso: str
) -> dict[str, Any]:
    """The event's ``Update`` in the transaction that closes it removing attendances (#211).

    Sets ``status`` ``CLOSED`` and ``updated_at``; with ``removed`` above zero
    also ``exam_count`` - ``removed`` (never below zero) and ``exam_removals``
    + ``removed``, as ``removed`` removals of an attendance would (RN020).
    Neither the name nor the profile is written, so a rename at the same
    instant is kept. Conditioned on the event existing, being ``OPEN`` and
    having both counters as read (each absent when None), like the guard of
    the closing (``close_event``, #198): any attendance or removal after the
    read refuses the whole transaction. With the counters fixed by the
    condition, the new values are computed by ``counters.after_closing``
    (the same values the route answers ``has_exams`` from) and written with
    ``SET``.

    Args:
        event: The event as read (open).
        counters: The counters read with it (``get_event_with_counters``).
        removed: How many attendances the same transaction removes.
        now_iso: Current UTC timestamp, the new ``updated_at``.
    """
    names = {"#status": "status", "#count": EXAM_COUNT, "#removals": EXAM_REMOVALS}
    values: dict[str, Any] = {
        ":closed": EventStatus.CLOSED.value,
        ":open": EventStatus.OPEN.value,
        ":now": now_iso,
    }
    sets = ["#status = :closed", "updated_at = :now"]
    if removed > 0:
        if (counters.exam_count or 0) < removed:
            logger.warning(
                "Event %s closed removing %d attendances with exam_count %s (not counted)",
                event.id,
                removed,
                counters.exam_count,
            )
        after = counters.after_closing(removed)
        sets += ["#count = :count_after", "#removals = :removals_after"]
        values[":count_after"] = after.exam_count
        values[":removals_after"] = after.exam_removals
    conditions = ["attribute_exists(id)", "#status = :open"]
    pinned = (("count", counters.exam_count), ("removals", counters.exam_removals))
    for placeholder, value in pinned:
        if value is None:
            conditions.append(f"attribute_not_exists(#{placeholder})")
        else:
            conditions.append(f"#{placeholder} = :{placeholder}")
            values[f":{placeholder}"] = value
    return {
        "Update": {
            "TableName": table(EVENTS_TABLE_ENV).name,
            "Key": {"id": event.id},
            "UpdateExpression": "SET " + ", ".join(sets),
            "ConditionExpression": " AND ".join(conditions),
            "ExpressionAttributeNames": names,
            "ExpressionAttributeValues": values,
        }
    }


def close_event(event: ExamEvent, counters: ExamCounters, *, keep_name: bool = False) -> bool:
    """Write the edit that closes the event, only while its exam counters are still the ones read.

    The same rewrite as ``save_event`` (``profile_id`` left out, and ``name``
    with ``keep_name``), conditioned on ``exam_count`` and ``exam_removals``
    being those of ``counters`` (each absent when None). The attendance adds
    1 to ``exam_count`` in the same transaction that writes the exam
    (RN005), and the removal of an attendance subtracts 1 from it and adds 1
    to ``exam_removals`` in the transaction that deletes the exam (RN020):
    any attendance or removal after the caller read the counters makes the
    write fail, and nothing of the edit is written (RN016, #198, #199).
    Both are needed: with ``exam_count`` alone, a removal and an attendance
    would bring it back to the value read (see the module docstring). A
    transaction holding the event item is handled by ``_guarded_rewrite``.

    Args:
        event: The event with the edit applied (status ``CLOSED``).
        counters: ``get_exam_counters`` read before the exams were counted.
        keep_name: Leave the stored name as it is (#221).

    Returns:
        True if written; False if a counter changed meanwhile, or the item
        stayed held by transactions (the caller counts the exams in progress
        again).

    Raises:
        NotFoundError: If the event was deleted meanwhile.
        ServiceUnavailableError: If the write or the re-read kept throttling (503).
    """
    arguments = _rewrite_arguments(event, keep_name=keep_name)
    conditions = []
    for placeholder, attribute, value in (
        ("count", EXAM_COUNT, counters.exam_count),
        ("removals", EXAM_REMOVALS, counters.exam_removals),
    ):
        arguments["ExpressionAttributeNames"][f"#{placeholder}"] = attribute
        if value is None:
            conditions.append(f"attribute_not_exists(#{placeholder})")
        else:
            conditions.append(f"#{placeholder} = :{placeholder}")
            arguments["ExpressionAttributeValues"][f":{placeholder}"] = value
    return _guarded_rewrite(event.id, arguments, " AND ".join(conditions), "Event closing")


def save_open_event(event: ExamEvent, *, keep_name: bool = False) -> bool:
    """Write an edit that keeps an open event open, only while it is still open (RN016, #212).

    The same rewrite as ``save_event`` (``profile_id`` left out, and ``name``
    with ``keep_name``), conditioned on the stored ``status`` still being
    ``OPEN``. The route reads the event at the start of the request: if
    another examiner closed it before this write (by ``PUT`` or by
    ``POST /events/{id}/close``, which may also have removed its
    attendances, #211), writing ``OPEN`` would reopen it without anyone
    asking, so nothing is written. The condition is on the status as
    stored, not on what was read: an event closed and reopened meanwhile is
    open again and the edit is written. A transaction holding the event item
    is handled by ``_guarded_rewrite``.

    Args:
        event: The event with the edit applied (status ``OPEN``).
        keep_name: Leave the stored name as it is (#221).

    Returns:
        True if written; False if the event is no longer open, or the item
        stayed held by transactions.

    Raises:
        NotFoundError: If the event was deleted meanwhile.
        ServiceUnavailableError: If the write or the re-read kept throttling (503).
    """
    arguments = _rewrite_arguments(event, keep_name=keep_name)
    arguments["ExpressionAttributeNames"]["#status"] = "status"
    arguments["ExpressionAttributeValues"][":open"] = EventStatus.OPEN.value
    return _guarded_rewrite(event.id, arguments, "#status = :open", "Open event edit")


def save_closed_event(event: ExamEvent, *, keep_name: bool = False) -> bool:
    """Write an edit that keeps a closed event closed, only while it is still closed.

    The same rewrite as ``save_event`` (``profile_id`` left out, and ``name``
    with ``keep_name``), conditioned on the stored ``status`` still being
    ``CLOSED``. Renaming an old closed event is accepted even with exams in
    progress from before #198, so the exams are not counted; but if the
    event was reopened meanwhile (and an attendance may have been confirmed
    in it), writing ``CLOSED`` would close an open event without the check
    of ``close_event``, so nothing is written (RN016, #198). A transaction
    holding the event item is handled by ``_guarded_rewrite``.

    Args:
        event: The event with the edit applied (status ``CLOSED``).
        keep_name: Leave the stored name as it is (#221).

    Returns:
        True if written; False if the event is no longer closed, or the item
        stayed held by transactions.

    Raises:
        NotFoundError: If the event was deleted meanwhile.
        ServiceUnavailableError: If the write or the re-read kept throttling (503).
    """
    arguments = _rewrite_arguments(event, keep_name=keep_name)
    arguments["ExpressionAttributeNames"]["#status"] = "status"
    arguments["ExpressionAttributeValues"][":closed"] = EventStatus.CLOSED.value
    return _guarded_rewrite(event.id, arguments, "#status = :closed", "Closed event edit")


def _event_fields(event: ExamEvent, *, with_profile: bool, keep_name: bool) -> dict[str, Any]:
    """The event's attributes a write rewrites, key included (for ``replace_fields``).

    ``profile_id`` only ``with_profile`` (a change of profile), and ``name``
    unless ``keep_name`` (an edit without ``name`` in the body, #221). An
    attribute left out is dropped from the dict, never set to None:
    ``replace_fields`` removes the attributes whose value is None, and the
    stored event would lose it.
    """
    left_out = set() if with_profile else {_PROFILE_ID}
    if keep_name:
        left_out.add(_NAME)
    return {key: value for key, value in _stored_fields(event).items() if key not in left_out}


def _rewrite_arguments(event: ExamEvent, *, keep_name: bool) -> dict[str, Any]:
    """``update_item`` arguments that rewrite the event's attributes but ``profile_id``.

    With ``keep_name``, ``name`` is left out too: the stored name stays,
    even one written after the event was read (#221).
    """
    return replace_fields(_event_fields(event, with_profile=False, keep_name=keep_name))


def _update_retrying_held(
    event_id: str, arguments: dict[str, Any], condition: str, label: str
) -> ClientError | None:
    """Run a conditional ``UpdateItem`` on the event, retrying while a transaction holds it.

    ``TransactionConflictException`` means a transaction holds the event item
    at this instant: an attendance (``exam_count``, RN005), a removal of an
    attendance (``exam_count`` and ``exam_removals``, RN020; in an open or a
    closed event since #210) or a marking (the open-event check, RN006).
    Botocore does not retry it, and it lasts as long as that transaction, so
    the write is tried again, with the same condition, up to
    ``_MAX_ATTEMPTS`` times in all, after short waits with jitter (about
    0.7 s at most, summed).

    Args:
        event_id: The event's id (``arguments`` already holds its ``Key``), for the log.
        arguments: ``replace_fields`` arguments plus the names and values of
            ``condition``.
        condition: The whole ``ConditionExpression``.
        label: Name of the write, for the log.

    Returns:
        None if written; otherwise the last refusal: a
        ``ConditionalCheckFailedException`` (the condition failed, not
        retried) or a ``TransactionConflictException`` (still held after
        every attempt).

    Raises:
        ServiceUnavailableError: If the write kept throttling (503).
        ClientError: Any other DynamoDB error, unchanged.
    """
    refused: ClientError | None = None
    for attempt in range(_MAX_ATTEMPTS):
        try:
            table(EVENTS_TABLE_ENV).update_item(**arguments, ConditionExpression=condition)
            return None
        except ClientError as exc:
            code = exc.response["Error"]["Code"]
            refused = exc
            if code == "ConditionalCheckFailedException":
                return exc
            if code != _TRANSACTION_CONFLICT:
                raise_if_throttled(exc, "UpdateItem on Events")
                raise
            logger.info(
                "%s met a transaction on event %s; attempt %d", label, event_id, attempt + 1
            )
            if attempt + 1 < _MAX_ATTEMPTS:
                time.sleep(_BACKOFF_SECONDS * 2**attempt * (1 + random.random()))
    return refused


def _guarded_rewrite(event_id: str, arguments: dict[str, Any], condition: str, label: str) -> bool:
    """Run the conditional ``UpdateItem`` of an edit on an existing event.

    A transaction holding the event item is retried by
    ``_update_retrying_held``. If the item is still held after every
    attempt, the write is reported as not written, like a failed condition:
    the caller checks the event again and answers 409.

    Args:
        event_id: The event's id (``arguments`` already holds its ``Key``).
        arguments: ``replace_fields`` arguments plus the names and values of
            ``condition``.
        condition: What must still hold in the stored event; ``attribute_exists(id)``
            is added.
        label: Name of the write, for the log.

    Returns:
        True if written; False if ``condition`` failed or the conflict persisted.

    Raises:
        NotFoundError: If the event was deleted meanwhile.
        ServiceUnavailableError: If the write or the re-read kept throttling (503).
        ClientError: Any other DynamoDB error, unchanged.
    """
    refused = _update_retrying_held(
        event_id, arguments, f"attribute_exists(id) AND {condition}", label
    )
    if refused is None:
        return True
    # Strongly consistent: it sees the deletion that made the condition fail.
    if get_item_or_busy(table(EVENTS_TABLE_ENV), {"id": event_id}, ConsistentRead=True):
        return False
    raise NotFoundError(MSG_EVENT_NOT_FOUND) from refused


def change_event_profile(event: ExamEvent, *, keep_name: bool = False) -> None:
    """Change the profile of an event that keeps its status, only if it has no exams (RN016).

    Rewrites the event's attributes, ``profile_id`` included (``name`` only
    without ``keep_name``, #221). The condition reads the ``exam_count`` kept
    by the attendance transaction (RN005), so an attendance confirmed after
    any earlier check still blocks the change, and nothing of the edit is
    written. It also requires the stored
    ``status`` to still be ``event.status`` (#212): the route read the event
    with that status and the edit keeps it, so an event closed meanwhile is
    not reopened by the change (and one reopened meanwhile is not closed
    again), like the edits without a change of profile (``save_open_event``,
    ``save_closed_event``). When the new profile is not the main one, the
    same transaction checks that it exists and is ``READY`` (see the module
    docstring).

    Args:
        event: The event with the edit applied; its status is the one read.
        keep_name: Leave the stored name as it is (#221).

    Raises:
        NotFoundError: If the event was deleted meanwhile, or the new profile
            does not exist (any more).
        ConflictError: If the event has exams, the new profile is not ready,
            the status changed meanwhile ("Outra alteração está em
            andamento. Tente de novo."), or the transaction kept conflicting
            after every retry.
        ServiceUnavailableError: If the write or a re-read kept throttling (503).
    """
    _change_profile(event, keep_status=True, keep_name=keep_name)


def change_event_profile_and_status(event: ExamEvent, *, keep_name: bool = False) -> None:
    """Change the profile of an event that also changes its status, only if it has no exams.

    The same write as ``change_event_profile`` without the condition on the
    status: reopening is asked on purpose (whatever the stored status is at
    the write), and closing an event without exams leaves none in progress
    (RN016, #198). Only the ``exam_count`` condition (and, for a stored
    profile, the profile's) holds it.

    Args:
        event: The event with the edit applied; its status is not the one read.
        keep_name: Leave the stored name as it is (#221).

    Raises:
        NotFoundError: If the event was deleted meanwhile, or the new profile
            does not exist (any more).
        ConflictError: If the event has exams, the new profile is not ready,
            or the transaction kept conflicting after every retry.
        ServiceUnavailableError: If the write or a re-read kept throttling (503).
    """
    _change_profile(event, keep_status=False, keep_name=keep_name)


def _change_profile(event: ExamEvent, *, keep_status: bool, keep_name: bool) -> None:
    """The conditional write of a change of profile (see ``change_event_profile``).

    The same arguments go to the ``UpdateItem`` (new profile: the main one)
    and to the ``Update`` of the transaction (a stored profile), so
    ``keep_name`` leaves ``name`` out of both.
    """
    arguments = replace_fields(_event_fields(event, with_profile=True, keep_name=keep_name))
    conditions = ["attribute_exists(id)", f"({NO_EXAMS_CONDITION})"]
    arguments["ExpressionAttributeValues"][":zero"] = 0
    if keep_status:
        conditions.append("#status = :kept")
        arguments["ExpressionAttributeNames"]["#status"] = "status"
        arguments["ExpressionAttributeValues"][":kept"] = event.status.value
    arguments["ConditionExpression"] = " AND ".join(conditions)
    if event.profile_id != MAIN_PROFILE_ID:
        update = {"Update": {"TableName": table(EVENTS_TABLE_ENV).name, **arguments}}
        _write_with_profile(event, update, "Event profile change")
        return
    try:
        table(EVENTS_TABLE_ENV).update_item(**arguments)
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise_if_throttled(exc, "UpdateItem on Events")
            raise
        raise _refused_change(event.id) from exc


def _refused_change(event_id: str) -> DomainError:
    """Tell why the conditional change of profile failed, re-reading the event.

    In the order of the route's answers: event deleted (404), event with
    exams (409, the profile is locked), otherwise its status changed
    meanwhile, or the exams came and went (409 "Outra alteração está em
    andamento. Tente de novo."; #212). The re-read is strongly consistent, so
    it sees the concurrent write.

    Raises:
        ServiceUnavailableError: If the re-read kept throttling (503).
    """
    item = get_item_or_busy(table(EVENTS_TABLE_ENV), {"id": event_id}, ConsistentRead=True)
    if not item:
        return NotFoundError(MSG_EVENT_NOT_FOUND)
    if int(item.get(EXAM_COUNT, 0)) > 0:
        return ConflictError(MSG_EVENT_PROFILE_LOCKED)
    return ConflictError(MSG_EVENT_TRY_AGAIN)


def _profile_error(profile_id: str) -> DomainError:
    """Tell why the profile check of the transaction failed, reading the profile again.

    Raises:
        ServiceUnavailableError: If the re-read kept throttling (503).
    """
    profile = profile_repo.get_profile(profile_id)
    if profile is None:
        return NotFoundError(MSG_PROFILE_NOT_FOUND)
    try:
        check_profile_usable(profile)
    except ConflictError as error:
        # Still copying, or being deleted: the message of its status.
        return error
    # Ready by the time of the re-read: the request may simply be repeated.
    return ConflictError(MSG_EVENT_TRY_AGAIN)


def _condition_error(
    event: ExamEvent, write: dict[str, Any], reasons: list[str | None]
) -> DomainError | None:
    """Translate the failed conditions of the event-with-profile transaction.

    In the order of the route's answers: event deleted (404), profile missing
    (404) or not ready (409), event with exams (409), status changed
    meanwhile (409 "try again", #212). Returns None when no condition failed
    (e.g. only a transaction conflict) or when a new event's id already
    existed (a UUID collision, left as the original error).

    Raises:
        ServiceUnavailableError: If a re-read kept throttling (503).
    """

    def failed(index: int) -> bool:
        return index < len(reasons) and reasons[index] == _CONDITION_FAILED

    refused = _refused_change(event.id) if "Update" in write and failed(_WRITE_EVENT) else None
    if isinstance(refused, NotFoundError):
        return refused
    if failed(_CHECK_PROFILE):
        return _profile_error(event.profile_id)
    return refused


def _transact(items: list[dict[str, Any]]) -> None:
    table(EVENTS_TABLE_ENV).meta.client.transact_write_items(TransactItems=items)


def _write_with_profile(event: ExamEvent, write: dict[str, Any], label: str) -> None:
    """Write the event and check its stored profile is ``READY``, in one transaction.

    Throttling of the whole request already outlasted botocore's retries and
    is a 503 at once. A cancelled transaction is translated by
    ``_condition_error``; with no failed condition, ``TransactionConflict``
    (e.g. the copy of another profile writing its progress on the profiles
    item) and throttled items are retried with a short backoff and, if they
    persist, become 409 "try again" and 503.

    Args:
        event: The event being written; its ``profile_id`` is the stored profile.
        write: The ``Put`` or ``Update`` of the event, first item of the transaction.
        label: Name of the transaction, for the log.

    Raises:
        DomainError: See ``create_event`` and ``change_event_profile``.
        ClientError: Any other DynamoDB error, unchanged.
    """
    items = [write, profile_repo.ready_condition_check(event.profile_id)]
    last_error: DomainError = ConflictError(MSG_EVENT_TRY_AGAIN)
    for attempt in range(_MAX_ATTEMPTS):
        try:
            _transact(items)
            return
        except ClientError as exc:
            code = exc.response["Error"]["Code"]
            if code in THROTTLING_ERRORS:
                logger.warning("%s transaction throttled after botocore retries: %s", label, code)
                raise ServiceUnavailableError(MSG_SERVICE_BUSY) from exc
            if code != _CANCELLED:
                raise
            reasons = [reason.get("Code") for reason in exc.response.get("CancellationReasons", [])]
            error = _condition_error(event, write, reasons)
            if error is not None:
                raise error from exc
            if _THROTTLED_REASONS.intersection(reasons):
                last_error = ServiceUnavailableError(MSG_SERVICE_BUSY)
            elif _CONFLICT in reasons:
                last_error = ConflictError(MSG_EVENT_TRY_AGAIN)
            else:
                raise
            if attempt + 1 < _MAX_ATTEMPTS:
                logger.info("%s transaction retry %d after %s", label, attempt + 1, reasons)
                time.sleep(_BACKOFF_SECONDS * 2**attempt * (1 + random.random()))
    raise last_error


def delete_event(event_id: str) -> None:
    """Delete an event only if it has no exam (RN016).

    The condition reads the ``exam_count`` kept by the attendance transaction,
    so an attendance confirmed after any earlier check still blocks the delete.

    Raises:
        ConflictError: If the event has exams.
        ServiceUnavailableError: If the delete kept throttling (503).
    """
    try:
        table(EVENTS_TABLE_ENV).delete_item(
            Key={"id": event_id},
            ConditionExpression=NO_EXAMS_CONDITION,
            ExpressionAttributeValues={":zero": 0},
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise_if_throttled(exc, "DeleteItem on Events")
            raise
        raise ConflictError(MSG_EVENT_HAS_EXAMS) from exc
