"""The ``name`` of ``PUT /events/{id}`` is optional (RN016; decision of 2026-12-11, #221).

Without ``name`` in the body (missing or ``null``), the stored name is kept,
and no write of the edit writes the ``name`` attribute: closing or reopening
without the name (only the ``status``) keeps a rename by another examiner,
even one written between the read and the write. A blank name is
still a 400, and a name sent is validated and written as before.

Unit tests of the domain (``edits_name``, ``update_event``) and of the
arguments of every repository write with ``keep_name``. The races through
the route are in ``tests/regression/test_221_*``.
"""

import os
import uuid
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from conftest import EXAMINER

from domain import events as event_rules
from domain import requirement_profiles as profile_rules
from domain.errors import ValidationError
from domain.events import MAX_NAME, EventStatus, ExamEvent
from domain.requirement_profiles import MAIN_PROFILE_ID
from repository import events as event_repo
from repository import requirement_profiles as profile_repo
from repository.tables import EVENTS_TABLE_ENV, table

NOW = "2026-12-11T12:00:00+00:00"
LATER = "2026-12-11T15:00:00+00:00"
OPEN, CLOSED = EventStatus.OPEN, EventStatus.CLOSED
# The name read at the start of the request (stale).
STALE = "Exame março/2027"
# The name another examiner wrote meanwhile.
RENAMED = "Exame março/2027 (turma da tarde)"
EVENT = ExamEvent("event-1", STALE, date(2027, 3, 20), OPEN, NOW, NOW)

TO_MAIN = pytest.mark.parametrize("to_main", [False, True], ids=["to-stored-profile", "to-main"])


# --- domain -------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "payload",
    [
        pytest.param({}, id="empty-body"),
        pytest.param({"status": "CLOSED"}, id="status-only"),
        pytest.param({"name": None, "status": "OPEN"}, id="null-name"),
        pytest.param({"exam_date": "2027-03-20"}, id="same-date-only"),
        pytest.param({"profile_id": "p-1"}, id="profile-only"),
    ],
)
def test_rn016_update_without_name_keeps_the_stored_name(payload: dict[str, Any]) -> None:
    existing = replace(EVENT, name=RENAMED)

    updated = event_rules.update_event(existing, payload, LATER)

    assert event_rules.edits_name(payload) is False
    assert updated.name == RENAMED
    assert updated.updated_at == LATER


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        pytest.param({"name": "Novo"}, "Novo", id="name"),
        pytest.param({"name": "  Novo  ", "status": "CLOSED"}, "Novo", id="trimmed"),
        pytest.param({"name": STALE}, STALE, id="same-name"),
        pytest.param({"name": "x" * MAX_NAME}, "x" * MAX_NAME, id="at-the-limit"),
    ],
)
def test_rn016_update_with_name_renames_as_before(payload: dict[str, Any], expected: str) -> None:
    updated = event_rules.update_event(replace(EVENT, name=RENAMED), payload, LATER)

    assert event_rules.edits_name(payload) is True
    assert updated.name == expected


@pytest.mark.parametrize(
    ("payload", "message"),
    [
        pytest.param({"name": ""}, "Campo obrigatório: Nome", id="empty"),
        pytest.param({"name": "   ", "status": "CLOSED"}, "Campo obrigatório: Nome", id="blank"),
        pytest.param({"name": "x" * (MAX_NAME + 1)}, "Nome: máximo de 80 caracteres", id="long"),
        pytest.param({"name": 0}, "Nome: valor inválido", id="zero"),
        pytest.param({"name": False}, "Nome: valor inválido", id="false"),
        pytest.param({"name": []}, "Nome: valor inválido", id="empty-list"),
        pytest.param({"name": {"a": 1}}, "Nome: valor inválido", id="object"),
    ],
)
def test_rn016_update_with_blank_long_or_wrong_type_name_is_refused(
    payload: dict[str, Any], message: str
) -> None:
    # Any value but a missing or null ``name`` is a rename, and is validated.
    assert event_rules.edits_name(payload) is True
    with pytest.raises(ValidationError) as error:
        event_rules.update_event(EVENT, payload, LATER)
    assert str(error.value) == message


@pytest.mark.parametrize(
    ("payload", "message"),
    [
        pytest.param({"status": "ARQUIVADO"}, "Situação: valor inválido", id="status"),
        pytest.param(
            {"name": None, "exam_date": "2027-03-21"},
            "A data do evento não pode ser alterada",
            id="date",
        ),
        pytest.param({"profile_id": 7}, "Perfil: valor inválido", id="profile"),
    ],
)
def test_rn016_update_without_name_still_checks_the_other_fields(
    payload: dict[str, Any], message: str
) -> None:
    with pytest.raises(ValidationError) as error:
        event_rules.update_event(EVENT, payload, LATER)
    assert str(error.value) == message


def test_rn016_update_name_is_checked_before_the_other_fields() -> None:
    # The order of the refusals does not change with the name present.
    with pytest.raises(ValidationError) as error:
        event_rules.update_event(EVENT, {"name": "", "status": "ARQUIVADO"}, LATER)
    assert str(error.value) == "Campo obrigatório: Nome"


# --- repository: the writes with ``keep_name`` -------------------------------------------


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


def _store_event(status: EventStatus, profile_id: str = MAIN_PROFILE_ID) -> None:
    """The event as stored: already renamed by another examiner."""
    event_repo.create_event(replace(EVENT, name=RENAMED, status=status, profile_id=profile_id))


def _edit(status: EventStatus, profile_id: str = MAIN_PROFILE_ID) -> ExamEvent:
    """The edit as the route builds it without ``name``: the stale name read at the start."""
    return replace(EVENT, name=STALE, status=status, profile_id=profile_id, updated_at=LATER)


def _item() -> dict[str, Any]:
    item = table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True).get("Item")
    assert item is not None, "o evento sumiu"
    return item


def _record_event_writes(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Record the arguments of every update of the event (the ``Update`` of a transaction too)."""
    events_table = os.environ[EVENTS_TABLE_ENV]
    original = BaseClient._make_api_call
    writes: list[dict[str, Any]] = []

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "UpdateItem" and api_params.get("TableName") == events_table:
            writes.append(dict(api_params))
        if operation_name == "TransactWriteItems":
            for entry in api_params.get("TransactItems", []):
                update = entry.get("Update")
                if update and update.get("TableName") == events_table:
                    writes.append(dict(update))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return writes


def _assert_name_left_out(writes: list[dict[str, Any]]) -> None:
    assert writes, "nenhuma gravação do evento"
    for write in writes:
        assert "name" not in write["ExpressionAttributeNames"].values(), write
        # Left out, not removed (``replace_fields`` removes the attributes set to None).
        assert "REMOVE" not in write["UpdateExpression"], write


def _assert_name_written(writes: list[dict[str, Any]]) -> None:
    assert writes, "nenhuma gravação do evento"
    for write in writes:
        assert "name" in write["ExpressionAttributeNames"].values(), write


def _save_event(keep: dict[str, bool]) -> EventStatus:
    _store_event(CLOSED)
    event_repo.save_event(_edit(OPEN), **keep)
    return OPEN


def _save_open_event(keep: dict[str, bool]) -> EventStatus:
    _store_event(OPEN)
    assert event_repo.save_open_event(_edit(OPEN), **keep) is True
    return OPEN


def _save_closed_event(keep: dict[str, bool]) -> EventStatus:
    _store_event(CLOSED)
    assert event_repo.save_closed_event(_edit(CLOSED), **keep) is True
    return CLOSED


def _close_event(keep: dict[str, bool]) -> EventStatus:
    _store_event(OPEN)
    counters = event_repo.get_exam_counters(EVENT.id)
    assert event_repo.close_event(_edit(CLOSED), counters, **keep) is True
    return CLOSED


SAVES = pytest.mark.parametrize(
    "save",
    [
        pytest.param(_save_event, id="save_event"),
        pytest.param(_save_open_event, id="save_open_event"),
        pytest.param(_save_closed_event, id="save_closed_event"),
        pytest.param(_close_event, id="close_event"),
    ],
)


@SAVES
def test_rn016_edit_write_with_keep_name_leaves_the_name_out(
    aws: None, monkeypatch: pytest.MonkeyPatch, save: Any
) -> None:
    writes = _record_event_writes(monkeypatch)

    status = save({"keep_name": True})

    _assert_name_left_out(writes)
    item = _item()
    assert (item["name"], item["status"], item["updated_at"]) == (RENAMED, status.value, LATER)


@SAVES
def test_rn016_edit_write_without_keep_name_still_writes_the_name(
    aws: None, monkeypatch: pytest.MonkeyPatch, save: Any
) -> None:
    # With the name in the body, nothing changes: the name of the edit is written.
    writes = _record_event_writes(monkeypatch)

    status = save({})

    _assert_name_written(writes)
    item = _item()
    assert (item["name"], item["status"], item["updated_at"]) == (STALE, status.value, LATER)


PROFILE_WRITES = pytest.mark.parametrize(
    ("change", "status"),
    [
        pytest.param(event_repo.change_event_profile, OPEN, id="change_event_profile"),
        pytest.param(
            event_repo.change_event_profile_and_status,
            CLOSED,
            id="change_event_profile_and_status",
        ),
    ],
)


@PROFILE_WRITES
@TO_MAIN
def test_rn016_profile_change_with_keep_name_leaves_the_name_out(
    aws: None, monkeypatch: pytest.MonkeyPatch, change: Any, status: EventStatus, to_main: bool
) -> None:
    # To the main profile it is an ``UpdateItem``; to a stored one, the ``Update``
    # of the transaction that checks the profile.
    stored = _store_profile()
    current, target = (stored, MAIN_PROFILE_ID) if to_main else (MAIN_PROFILE_ID, stored)
    _store_event(OPEN, current)
    writes = _record_event_writes(monkeypatch)

    change(_edit(status, target), keep_name=True)

    _assert_name_left_out(writes)
    item = _item()
    assert (item["name"], item["status"], item["profile_id"]) == (RENAMED, status.value, target)


@PROFILE_WRITES
@TO_MAIN
def test_rn016_profile_change_without_keep_name_still_writes_the_name(
    aws: None, monkeypatch: pytest.MonkeyPatch, change: Any, status: EventStatus, to_main: bool
) -> None:
    stored = _store_profile()
    current, target = (stored, MAIN_PROFILE_ID) if to_main else (MAIN_PROFILE_ID, stored)
    _store_event(OPEN, current)
    writes = _record_event_writes(monkeypatch)

    change(_edit(status, target))

    _assert_name_written(writes)
    item = _item()
    assert (item["name"], item["status"], item["profile_id"]) == (STALE, status.value, target)
