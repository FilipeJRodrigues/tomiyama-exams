"""Edits that keep the event's status are written only while it is still stored (RN016, #212).

Unit tests of the repository writes chosen by ``PUT /events/{id}``:

- ``save_open_event`` (an open event renamed): only while it is still open;
- ``change_event_profile`` (a change of profile keeping the status read):
  only while the stored status is still that one, besides the exams lock;
- ``change_event_profile_and_status`` (a change of profile that also reopens
  or closes): no condition on the status, only the exams lock;
- the answer of a refused change of profile: event deleted (404), event with
  exams (409, the profile is locked), otherwise 409 "try again".

The races through the route (closing by ``PUT`` and by ``POST /close``,
reopening) are in ``tests/regression/test_212_*``.
"""

import uuid
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from conftest import (
    EXAMINER,
    api_event,
    before_dynamodb_call,
    dynamodb_snapshot,
    response_json,
)

from domain import requirement_profiles as profile_rules
from domain.errors import ConflictError, NotFoundError
from domain.events import (
    MSG_EVENT_NOT_FOUND,
    MSG_EVENT_PROFILE_LOCKED,
    MSG_EVENT_TRY_AGAIN,
    EventStatus,
    ExamEvent,
)
from domain.requirement_profiles import MAIN_PROFILE_ID
from handlers import events as event_handlers
from repository import events as event_repo
from repository import requirement_profiles as profile_repo
from repository.tables import EVENTS_TABLE_ENV, table

NOW = "2026-12-03T12:00:00+00:00"
LATER = "2026-12-03T15:00:00+00:00"
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
NEW_NAME = "Exame março/2027 (turma da tarde)"
OPEN, CLOSED = EventStatus.OPEN, EventStatus.CLOSED

STATUSES = pytest.mark.parametrize("status", [OPEN, CLOSED], ids=["open", "closed"])
TO_MAIN = pytest.mark.parametrize("to_main", [False, True], ids=["to-stored-profile", "to-main"])


def _store_profile() -> str:
    """A ready profile (no items: the event only checks its status)."""
    profile_id = str(uuid.uuid4())
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id=profile_id,
            name="Perfil do Sensei",
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready(profile_id, NOW, 0, 0)
    return profile_id


def _profiles(to_main: bool) -> tuple[str, str]:
    """``(current, new)`` profile: to the main one, the event starts on a stored one."""
    stored = _store_profile()
    return (stored, MAIN_PROFILE_ID) if to_main else (MAIN_PROFILE_ID, stored)


def _store_event(status: EventStatus, profile_id: str = MAIN_PROFILE_ID) -> ExamEvent:
    stored = replace(EVENT, status=status, profile_id=profile_id)
    event_repo.create_event(stored)
    return stored


def _set_exam_count(count: int) -> None:
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET exam_count = :count",
        ExpressionAttributeValues={":count": count},
    )


def _item() -> dict[str, Any] | None:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True).get("Item")


def _edit(status: EventStatus, profile_id: str) -> ExamEvent:
    """The event as the route writes it: new name, ``status`` and ``profile_id``."""
    return replace(EVENT, name=NEW_NAME, status=status, profile_id=profile_id, updated_at=LATER)


# --- save_open_event ----------------------------------------------------------------------


def test_rn016_save_open_event_writes_an_open_event(aws: None) -> None:
    _store_event(OPEN)
    _set_exam_count(2)

    assert event_repo.save_open_event(_edit(OPEN, MAIN_PROFILE_ID)) is True

    item = _item()
    assert item is not None
    assert (item["name"], item["status"], item["updated_at"]) == (NEW_NAME, "OPEN", LATER)
    # The counter is kept (not a field of the model).
    assert int(item["exam_count"]) == 2


def test_rn016_save_open_event_does_not_write_the_profile(aws: None) -> None:
    # Only the change of profile writes ``profile_id`` (#144): a slow rename
    # never brings an old profile back.
    _store_event(OPEN)
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET profile_id = :profile",
        ExpressionAttributeValues={":profile": "other-profile"},
    )

    assert event_repo.save_open_event(_edit(OPEN, MAIN_PROFILE_ID)) is True

    item = _item()
    assert item is not None
    assert (item["name"], item["profile_id"]) == (NEW_NAME, "other-profile")


def test_rn016_save_open_event_does_not_reopen_a_closed_event(aws: None) -> None:
    _store_event(CLOSED)
    snapshot = dynamodb_snapshot()

    assert event_repo.save_open_event(_edit(OPEN, MAIN_PROFILE_ID)) is False

    assert dynamodb_snapshot() == snapshot


def test_rn016_save_open_event_of_a_deleted_event_is_404(aws: None) -> None:
    with pytest.raises(NotFoundError) as refused:
        event_repo.save_open_event(_edit(OPEN, MAIN_PROFILE_ID))

    assert refused.value.message == MSG_EVENT_NOT_FOUND
    assert _item() is None


# --- change_event_profile (keeps the status read) -------------------------------------------


@STATUSES
@TO_MAIN
def test_rn016_change_event_profile_keeping_the_stored_status_is_written(
    aws: None, status: EventStatus, to_main: bool
) -> None:
    current, target = _profiles(to_main)
    _store_event(status, current)

    event_repo.change_event_profile(_edit(status, target))

    item = _item()
    assert item is not None
    assert (item["name"], item["status"], item["profile_id"]) == (NEW_NAME, status.value, target)


@STATUSES
@TO_MAIN
def test_rn016_change_event_profile_refuses_a_status_changed_meanwhile(
    aws: None, status: EventStatus, to_main: bool
) -> None:
    # Read with ``status``, kept by the edit; another examiner changed it meanwhile.
    current, target = _profiles(to_main)
    _store_event(CLOSED if status is OPEN else OPEN, current)
    snapshot = dynamodb_snapshot()

    with pytest.raises(ConflictError) as refused:
        event_repo.change_event_profile(_edit(status, target))

    assert refused.value.message == MSG_EVENT_TRY_AGAIN
    assert dynamodb_snapshot() == snapshot


@TO_MAIN
def test_rn016_change_event_profile_with_exams_is_locked_before_the_status(
    aws: None, to_main: bool
) -> None:
    # Both conditions fail: the event's exams answer first (the documented order).
    current, target = _profiles(to_main)
    _store_event(OPEN, current)
    _set_exam_count(1)
    snapshot = dynamodb_snapshot()

    with pytest.raises(ConflictError) as refused:
        event_repo.change_event_profile(_edit(CLOSED, target))

    assert refused.value.message == MSG_EVENT_PROFILE_LOCKED
    assert dynamodb_snapshot() == snapshot


@TO_MAIN
def test_rn016_change_event_profile_with_exams_gone_by_the_reread_asks_to_try_again(
    aws: None, monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    # Refused by the exams, which were removed before the re-read (RN020): the
    # profile is no longer locked, so the request may simply be repeated.
    current, target = _profiles(to_main)
    _store_event(OPEN, current)
    _set_exam_count(1)
    reread = before_dynamodb_call(
        monkeypatch, "GetItem", "EVENTS_TABLE", lambda: _set_exam_count(0)
    )

    with pytest.raises(ConflictError) as refused:
        event_repo.change_event_profile(_edit(OPEN, target))

    assert reread, "the event was read again after the refusal"
    assert refused.value.message == MSG_EVENT_TRY_AGAIN
    item = _item()
    assert item is not None
    assert (item["name"], item["profile_id"]) == (EVENT.name, current)


@TO_MAIN
def test_rn016_change_event_profile_of_a_deleted_event_is_404(aws: None, to_main: bool) -> None:
    _, target = _profiles(to_main)

    with pytest.raises(NotFoundError) as refused:
        event_repo.change_event_profile(_edit(OPEN, target))

    assert refused.value.message == MSG_EVENT_NOT_FOUND
    assert _item() is None


# --- change_event_profile_and_status (reopens or closes) -----------------------------------


@pytest.mark.parametrize("stored_status", [OPEN, CLOSED], ids=["stored-open", "stored-closed"])
@STATUSES
@TO_MAIN
def test_rn016_change_event_profile_and_status_is_written_whatever_the_stored_status(
    aws: None, stored_status: EventStatus, status: EventStatus, to_main: bool
) -> None:
    # Reopening is asked on purpose, and an event without exams may be closed:
    # the stored status at the write does not matter.
    current, target = _profiles(to_main)
    _store_event(stored_status, current)

    event_repo.change_event_profile_and_status(_edit(status, target))

    item = _item()
    assert item is not None
    assert (item["name"], item["status"], item["profile_id"]) == (NEW_NAME, status.value, target)


@TO_MAIN
def test_rn016_change_event_profile_and_status_still_refuses_an_event_with_exams(
    aws: None, to_main: bool
) -> None:
    current, target = _profiles(to_main)
    _store_event(CLOSED, current)
    _set_exam_count(1)
    snapshot = dynamodb_snapshot()

    with pytest.raises(ConflictError) as refused:
        event_repo.change_event_profile_and_status(_edit(OPEN, target))

    assert refused.value.message == MSG_EVENT_PROFILE_LOCKED
    assert dynamodb_snapshot() == snapshot


@TO_MAIN
def test_rn016_change_event_profile_and_status_of_a_deleted_event_is_404(
    aws: None, to_main: bool
) -> None:
    _, target = _profiles(to_main)

    with pytest.raises(NotFoundError) as refused:
        event_repo.change_event_profile_and_status(_edit(OPEN, target))

    assert refused.value.message == MSG_EVENT_NOT_FOUND
    assert _item() is None


# --- through the route: closing with a change of profile ------------------------------------


@TO_MAIN
def test_rn016_closing_with_a_change_of_profile_after_another_closed_it_is_written(
    aws: None, monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    # Read open; another examiner closes it before the write. The request
    # closes it too (without exams, none in progress): it is written, with
    # the new profile, and the event stays closed.
    current, target = _profiles(to_main)
    _store_event(OPEN, current)

    def close() -> None:
        closing = event_handlers.update_event(
            api_event(
                EXAMINER, path={"id": EVENT.id}, body={"name": EVENT.name, "status": "CLOSED"}
            ),
            None,
        )
        assert closing["statusCode"] == 200, closing["body"]

    write = "UpdateItem" if to_main else "TransactWriteItems"
    raced = before_dynamodb_call(monkeypatch, write, "EVENTS_TABLE", close)

    response = event_handlers.update_event(
        api_event(
            EXAMINER,
            path={"id": EVENT.id},
            body={"name": NEW_NAME, "status": "CLOSED", "profile_id": target},
        ),
        None,
    )

    assert raced, "the other closing ran before the write"
    assert response["statusCode"] == 200, response["body"]
    assert response_json(response)["status"] == "CLOSED"
    item = _item()
    assert item is not None
    assert (item["name"], item["status"], item["profile_id"]) == (NEW_NAME, "CLOSED", target)
