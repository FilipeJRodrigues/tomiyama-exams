"""QA of ``has_exams`` in the events (RN016, § 3.2.1, § 6.5; #144, step 4d-1).

Cases the step's tests did not cover: the mirror of the lock with a negative
counter and with the counters read for the closing; no write of any route
puts ``has_exams`` in the item (every ``PutItem``, ``UpdateItem`` and
``TransactWriteItems`` on ``Events``, each path of ``PUT``, the creation in a
transaction and ``POST /events/{id}/close``); ``has_exams`` of other types in
the body; the change of profile that also changes the status; the closing by
``PUT`` of an event whose only attendance was removed; ``POST /events/{id}/close``
removing every attendance, some of them, or none, with the counters written
exactly as before (#198/#199); the rename kept by a closing without the name
(#221); and the guardian's routes, which never show it (LGPD: it tells about
other students' attendances).
"""

import os
import uuid
from dataclasses import replace
from typing import Any

import boto3
import pytest
from botocore.client import BaseClient
from conftest import (
    DYNAMODB_WRITES,
    EXAMINER,
    GUARDIAN,
    SCENARIO_SENSEI,
    CopyInvocations,
    api_event,
    before_dynamodb_call,
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import requirement_profiles as profile_rules
from domain.settings import AcademySettings
from handlers import events as handlers
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirement_profiles as profile_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, EXAM_COUNT, EXAM_REMOVALS, item_has_exams

NOW = "2026-12-12T12:00:00+00:00"
RENAMED = "Exame março/2027 (turma da tarde)"
PROFILE_LOCKED = (
    "O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames"
)


# --- helpers ---------------------------------------------------------------


def _events_table() -> Any:
    return boto3.resource("dynamodb").Table(os.environ["EVENTS_TABLE"])


def _stored(event_id: str) -> dict[str, Any]:
    return _events_table().get_item(Key={"id": event_id}, ConsistentRead=True)["Item"]


def _set_exam_count(event_id: str, value: int) -> None:
    _events_table().update_item(
        Key={"id": event_id},
        UpdateExpression="SET #count = :value",
        ExpressionAttributeNames={"#count": EXAM_COUNT},
        ExpressionAttributeValues={":value": value},
    )


def _store_profile(name: str = "Perfil do Sensei") -> str:
    profile_id = str(uuid.uuid4())
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id=profile_id,
            name=name,
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready(profile_id, NOW, 0, 0)
    return profile_id


def _create(**body: Any) -> dict[str, Any]:
    payload = {"name": "Exame março/2027", "exam_date": "2027-03-20", **body}
    response = handlers.create_event(api_event(EXAMINER, body=payload), None)
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _put(event_id: str, body: dict[str, Any]) -> dict[str, Any]:
    return handlers.update_event(api_event(EXAMINER, path={"id": event_id}, body=body), None)


def _put_ok(event_id: str, body: dict[str, Any]) -> dict[str, Any]:
    response = _put(event_id, body)
    assert response["statusCode"] == 200, response["body"]
    return response_json(response)


def _get(event_id: str) -> dict[str, Any]:
    response = handlers.get_event(api_event(EXAMINER, path={"id": event_id}), None)
    assert response["statusCode"] == 200, response["body"]
    return response_json(response)


def _attend(event_id: str, student_id: str = "student-1") -> dict[str, Any]:
    if student_repo.get_student(student_id) is None:
        student_repo.create_student(replace(make_student(), id=student_id))
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student_id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _remove(event_id: str, student_id: str = "student-1") -> None:
    response = exam_handlers.remove_attendance(
        api_event(EXAMINER, path={"id": event_id, "student_id": student_id}), None
    )
    assert response["statusCode"] == 204, response["body"]


def _decide(event_id: str, student_id: str = "student-1") -> None:
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SCENARIO_SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    response = exam_handlers.decide_exam(
        api_event(
            SCENARIO_SENSEI,
            path={"id": event_id, "student_id": student_id},
            body={"result": "FAILED"},
        ),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def _close_removing(event_id: str, student_ids: list[str]) -> dict[str, Any]:
    removals = []
    for student_id in student_ids:
        exam = exam_repo.get_exam(event_id, student_id)
        assert exam is not None
        removals.append({"student_id": student_id, "exam_id": exam.id})
    response = handlers.close_with_removals(
        api_event(EXAMINER, path={"id": event_id}, body={"remove_attendance_of": removals}),
        None,
    )
    assert response["statusCode"] == 200, response["body"]
    return response_json(response)


def _counters(event_id: str) -> tuple[int | None, int | None]:
    item = _stored(event_id)
    return (
        int(item[EXAM_COUNT]) if EXAM_COUNT in item else None,
        int(item[EXAM_REMOVALS]) if EXAM_REMOVALS in item else None,
    )


def _spy_event_writes(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any]]]:
    """Record every write that reaches ``Events`` (any operation, any path)."""
    table_name = os.environ[EVENTS_TABLE_ENV]
    calls: list[tuple[str, dict[str, Any]]] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name in DYNAMODB_WRITES and table_name in dynamodb_tables_of(api_params):
            calls.append((operation_name, dict(api_params)))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return calls


def _assert_never_written(calls: list[tuple[str, dict[str, Any]]], event_id: str) -> None:
    assert calls, "no write reached Events"
    for operation, params in calls:
        assert "has_exams" not in repr(params), (operation, params)
    assert "has_exams" not in _stored(event_id)


def _keys_anywhere(value: Any) -> set[str]:
    if isinstance(value, dict):
        found = set(value)
        for inner in value.values():
            found |= _keys_anywhere(inner)
        return found
    if isinstance(value, list):
        found: set[str] = set()
        for inner in value:
            found |= _keys_anywhere(inner)
        return found
    return set()


# --- the mirror of the lock ------------------------------------------------


@pytest.mark.parametrize("to_main", [False, True], ids=["to-stored-profile", "to-main"])
def test_rn016_negative_count_has_exams_and_the_change_is_refused(aws: None, to_main: bool) -> None:
    """A counter below zero (only by hand) fails ``exam_count = 0``: has_exams and a 409."""
    stored_profile = _store_profile()
    created = _create(profile_id=stored_profile) if to_main else _create()
    _set_exam_count(created["id"], -1)
    before = _stored(created["id"])["profile_id"]

    has_exams = _get(created["id"])["has_exams"]
    response = _put(created["id"], {"profile_id": "main" if to_main else stored_profile})

    assert has_exams is True
    assert response["statusCode"] == 409, response["body"]
    assert _stored(created["id"])["profile_id"] == before


@pytest.mark.parametrize("exam_count", [None, 0, 1, 2, 30])
def test_rn016_closing_counters_agree_with_the_read_event(
    aws: None, exam_count: int | None
) -> None:
    """``ExamCounters.has_exams`` (closing) and ``item_has_exams`` (every read) agree."""
    created = _create()
    if exam_count is not None:
        _set_exam_count(created["id"], exam_count)

    read, counters = event_repo.get_event_with_counters(created["id"])

    assert read.has_exams is item_has_exams(_stored(created["id"]))
    assert counters.has_exams is read.has_exams
    assert event_repo.get_exam_counters(created["id"]).has_exams is read.has_exams
    assert read.has_exams is (exam_count not in (None, 0))


# --- no write stores has_exams -----------------------------------------------


@pytest.mark.parametrize("stored_profile", [False, True], ids=["main-put", "transaction-put"])
def test_rn016_creation_never_writes_has_exams(
    aws: None, monkeypatch: pytest.MonkeyPatch, stored_profile: bool
) -> None:
    body = {"profile_id": _store_profile()} if stored_profile else {}
    calls = _spy_event_writes(monkeypatch)

    created = _create(has_exams=True, **body)

    assert created["has_exams"] is False
    _assert_never_written(calls, created["id"])
    assert {operation for operation, _ in calls} == (
        {"TransactWriteItems"} if stored_profile else {"PutItem"}
    )


@pytest.mark.parametrize("with_exams", [False, True], ids=["without-exams", "with-exams"])
@pytest.mark.parametrize(
    ("closed_before", "body"),
    [
        (False, {"name": "Exame abril/2027"}),  # save_open_event
        (False, {"status": "OPEN"}),  # save_open_event, keep_name
        (False, {"status": "CLOSED"}),  # close_event, keep_name
        (False, {"name": "Exame abril/2027", "status": "CLOSED"}),  # close_event
        (True, {"name": "Exame abril/2027"}),  # save_closed_event
        (True, {}),  # save_closed_event, keep_name
        (True, {"status": "OPEN"}),  # save_event, keep_name
        (True, {"name": "Exame abril/2027", "status": "OPEN"}),  # save_event
    ],
    ids=[
        "rename-open",
        "open-without-name",
        "close-without-name",
        "close-with-name",
        "rename-closed",
        "closed-without-name",
        "reopen-without-name",
        "reopen-with-name",
    ],
)
def test_rn016_no_edit_without_change_of_profile_writes_has_exams(
    seeded: None,
    monkeypatch: pytest.MonkeyPatch,
    with_exams: bool,
    closed_before: bool,
    body: dict[str, Any],
) -> None:
    exam_event = _create()
    if with_exams:
        _attend(exam_event["id"])
        _decide(exam_event["id"])
    if closed_before:
        _put_ok(exam_event["id"], {"status": "CLOSED"})
    counters_before = _counters(exam_event["id"])
    calls = _spy_event_writes(monkeypatch)

    answer = _put_ok(exam_event["id"], {**body, "has_exams": not with_exams})

    assert answer["has_exams"] is with_exams
    _assert_never_written(calls, exam_event["id"])
    # The edit writes neither counter (#198, #199).
    assert _counters(exam_event["id"]) == counters_before


@pytest.mark.parametrize("to_main", [False, True], ids=["to-stored-profile", "to-main"])
@pytest.mark.parametrize(
    ("closed_before", "status", "expected_status"),
    [
        (False, None, "OPEN"),  # change_event_profile
        (False, "CLOSED", "CLOSED"),  # change_event_profile_and_status (closing)
        (True, None, "CLOSED"),  # change_event_profile (kept closed)
        (True, "OPEN", "OPEN"),  # change_event_profile_and_status (reopening)
    ],
    ids=["open", "open-to-closed", "closed", "closed-to-open"],
)
@pytest.mark.parametrize("name", [None, "Exame abril/2027"], ids=["keep-name", "with-name"])
def test_rn016_change_of_profile_with_or_without_status_answers_no_exams(
    aws: None,
    monkeypatch: pytest.MonkeyPatch,
    to_main: bool,
    closed_before: bool,
    status: str | None,
    expected_status: str,
    name: str | None,
) -> None:
    stored_profile = _store_profile()
    created = _create(profile_id=stored_profile) if to_main else _create()
    target = "main" if to_main else stored_profile
    if closed_before:
        _put_ok(created["id"], {"status": "CLOSED"})
    body: dict[str, Any] = {"profile_id": target, "has_exams": True}
    if status is not None:
        body["status"] = status
    if name is not None:
        body["name"] = name
    calls = _spy_event_writes(monkeypatch)

    answer = _put_ok(created["id"], body)

    assert answer["has_exams"] is False
    assert answer["status"] == expected_status
    assert answer["profile_id"] == target
    assert answer["name"] == (name or created["name"])
    stored = _stored(created["id"])
    assert stored["profile_id"] == target
    assert stored["status"] == expected_status
    assert stored["name"] == (name or created["name"])
    _assert_never_written(calls, created["id"])
    assert _get(created["id"])["has_exams"] is False


def test_rn020_change_of_profile_after_removing_the_only_attendance(
    seeded: None, copy_invocations: CopyInvocations
) -> None:
    """The counter is back at zero (present): the change and its answer pass, closing too."""
    profile_id = _store_profile()
    exam_event = _create()
    _attend(exam_event["id"])
    _remove(exam_event["id"])

    answer = _put_ok(exam_event["id"], {"profile_id": profile_id, "status": "CLOSED"})

    assert answer["has_exams"] is False
    assert answer["status"] == "CLOSED"
    assert _counters(exam_event["id"]) == (0, 1)
    assert "has_exams" not in _stored(exam_event["id"])


# --- has_exams of other types in the body ------------------------------------


@pytest.mark.parametrize("value", [1, 0, [], [True], {"x": 1}, "false", 1.5])
@pytest.mark.parametrize(
    "body",
    [{}, {"status": "CLOSED"}, {"name": "Exame abril/2027"}],
    ids=["only-has-exams", "close", "rename"],
)
def test_rn016_has_exams_of_any_type_in_the_put_body_is_ignored(
    seeded: None, value: Any, body: dict[str, Any]
) -> None:
    exam_event = _create()
    _attend(exam_event["id"])
    _decide(exam_event["id"])

    answer = _put_ok(exam_event["id"], {**body, "has_exams": value})

    assert answer["has_exams"] is True
    assert "has_exams" not in _stored(exam_event["id"])


@pytest.mark.parametrize("value", [0, [], "true"])
def test_rn016_has_exams_in_the_post_body_with_a_stored_profile_is_ignored(
    aws: None, value: Any
) -> None:
    created = _create(profile_id=_store_profile(), has_exams=value)

    assert created["has_exams"] is False
    assert "has_exams" not in _stored(created["id"])


# --- closing by PUT ----------------------------------------------------------


def test_rn020_closing_by_put_after_removing_the_only_attendance_has_no_exams(
    seeded: None, copy_invocations: CopyInvocations
) -> None:
    exam_event = _create()
    _attend(exam_event["id"])
    _remove(exam_event["id"])

    answer = _put_ok(exam_event["id"], {"status": "CLOSED"})

    assert answer["has_exams"] is False
    assert _get(exam_event["id"])["has_exams"] is False
    assert _counters(exam_event["id"]) == (0, 1)


def test_rn016_closing_without_name_keeps_a_rename_and_answers_has_exams(
    seeded: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#221 with 4d-1: the rename in between is kept; has_exams is the count the write held."""
    exam_event = _create()
    _attend(exam_event["id"])
    _decide(exam_event["id"])

    def rename() -> None:
        _put_ok(exam_event["id"], {"name": RENAMED})

    triggered = before_dynamodb_call(monkeypatch, "UpdateItem", EVENTS_TABLE_ENV, rename)

    answer = _put_ok(exam_event["id"], {"status": "CLOSED"})

    assert triggered, "the rename did not happen in between"
    assert answer["status"] == "CLOSED"
    assert answer["has_exams"] is True
    assert _stored(exam_event["id"])["name"] == RENAMED
    assert _get(exam_event["id"]) | {"updated_at": None} == answer | {
        "name": RENAMED,
        "updated_at": None,
    }


# --- POST /events/{id}/close -------------------------------------------------


def test_rn020_close_removing_every_attendance_answers_no_exams(
    seeded: None, copy_invocations: CopyInvocations
) -> None:
    exam_event = _create()
    _attend(exam_event["id"], "student-1")
    _attend(exam_event["id"], "student-2")
    _remove(exam_event["id"], "student-2")
    _attend(exam_event["id"], "student-3")

    closed = _close_removing(exam_event["id"], ["student-1", "student-3"])

    assert closed["removed_count"] == 2
    assert closed["event"]["has_exams"] is False
    # 2 attendances counted, 1 removal before: minus 2, plus 2 (#199).
    assert _counters(exam_event["id"]) == (0, 3)
    assert _get(exam_event["id"]) == closed["event"]
    assert "has_exams" not in _stored(exam_event["id"])


def test_rn020_close_removing_some_keeps_has_exams_with_decided_exams(
    seeded: None, copy_invocations: CopyInvocations
) -> None:
    exam_event = _create()
    for student_id in ("student-1", "student-2", "student-3"):
        _attend(exam_event["id"], student_id)
    _decide(exam_event["id"], "student-2")

    closed = _close_removing(exam_event["id"], ["student-1", "student-3"])

    assert closed["removed_count"] == 2
    assert closed["event"]["has_exams"] is True
    assert _counters(exam_event["id"]) == (1, 2)
    assert _get(exam_event["id"]) == closed["event"]


@pytest.mark.parametrize(
    ("history", "expected_counters"),
    [("never", (None, None)), ("removed", (0, 1))],
    ids=["no-counter", "counter-back-at-zero"],
)
def test_rn016_close_with_an_empty_list_has_no_exams_and_writes_no_counter(
    seeded: None,
    copy_invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    history: str,
    expected_counters: tuple[int | None, int | None],
) -> None:
    exam_event = _create()
    if history == "removed":
        _attend(exam_event["id"])
        _remove(exam_event["id"])
    calls = _spy_event_writes(monkeypatch)

    closed = _close_removing(exam_event["id"], [])

    assert closed == {"event": _get(exam_event["id"]), "removed_count": 0}
    assert closed["event"]["has_exams"] is False
    assert _counters(exam_event["id"]) == expected_counters
    _assert_never_written(calls, exam_event["id"])


def test_rn020_close_removing_an_attendance_the_counter_missed_has_no_exams(
    seeded: None, copy_invocations: CopyInvocations
) -> None:
    """Counter at zero with one exam in progress (data by hand): it stays at zero, False."""
    exam_event = _create()
    _attend(exam_event["id"])
    _set_exam_count(exam_event["id"], 0)

    closed = _close_removing(exam_event["id"], ["student-1"])

    assert closed["event"]["has_exams"] is False
    assert _counters(exam_event["id"]) == (0, 1)
    assert _get(exam_event["id"])["has_exams"] is False


# --- the guardian never sees it ------------------------------------------------


def test_rn013_guardian_routes_do_not_show_has_exams(seeded: None) -> None:
    """Notices and the student list name the event, never whether it has other exams."""
    exam_event = _create()
    _attend(exam_event["id"])
    student_repo.create_student(replace(make_student(), id="student-2", full_name="Bia"))

    listed = student_handlers.list_students(api_event(GUARDIAN), None)
    notices = student_handlers.list_student_exam_notices(
        api_event(GUARDIAN, path={"id": "student-2"}), None
    )
    refused = handlers.get_event(api_event(GUARDIAN, path={"id": exam_event["id"]}), None)

    assert listed["statusCode"] == 200, listed["body"]
    assert notices["statusCode"] == 200, notices["body"]
    assert response_json(notices), "the notice of the open event was expected"
    for response in (listed, notices):
        assert "has_exams" not in _keys_anywhere(response_json(response))
    assert refused["statusCode"] == 403
