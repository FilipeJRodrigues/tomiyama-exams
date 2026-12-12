"""The events say whether they have exams (RN016, § 3.2.1, § 6.5; #144, step 4d-1).

The profile of an event changes only while the event has no exams, and the
form shows it read-only once it has. Every answer that brings an event has
the read-only ``has_exams``, computed from the stored ``exam_count`` exactly
as the condition of the change of profile (``NO_EXAMS_CONDITION``): True
exactly when that write refuses the change. It is never stored, and a
``has_exams`` in the body changes nothing (like ``created_at``). It only
informs: the write still checks the lock, so a stale False still gets the 409.

Here: a new event, an attendance, the removal of the attendance (RN020),
events stored before the counter, the coherence with the lock for every
stored count, the body, and the answers of ``PUT`` (the value read, or the one
the write pins), of ``POST /events/{id}/close`` and of the exam sheet.
"""

import os
import uuid
from dataclasses import replace
from decimal import Decimal
from typing import Any

import boto3
import pytest
from conftest import (
    EXAMINER,
    SCENARIO_EMPTY_EVENT_ID,
    SCENARIO_EVENT_ID,
    SCENARIO_OTHER_STUDENT_ID,
    SCENARIO_SENSEI,
    SCENARIO_STUDENT_ID,
    CopyInvocations,
    api_event,
    make_student,
    response_json,
)

from domain import requirement_profiles as profile_rules
from domain.settings import AcademySettings
from handlers import events as handlers
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirement_profiles as profile_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.events import ExamCounters
from repository.tables import EXAM_COUNT, item_has_exams

NOW = "2026-12-12T12:00:00+00:00"
PROFILE_LOCKED = (
    "O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames"
)
EVENT_KEYS = {
    "id",
    "name",
    "exam_date",
    "status",
    "created_at",
    "updated_at",
    "profile_id",
    "has_exams",
}


# --- helpers ---------------------------------------------------------------


def _events_table() -> Any:
    return boto3.resource("dynamodb").Table(os.environ["EVENTS_TABLE"])


def _stored(event_id: str) -> dict[str, Any]:
    return _events_table().get_item(Key={"id": event_id}, ConsistentRead=True)["Item"]


def _set_exam_count(event_id: str, value: int) -> None:
    """Set the counter by hand (no exam in ``Exams``: the route's early query finds none)."""
    _events_table().update_item(
        Key={"id": event_id},
        UpdateExpression="SET #count = :value",
        ExpressionAttributeNames={"#count": EXAM_COUNT},
        ExpressionAttributeValues={":value": value},
    )


def _store_profile(name: str) -> str:
    """Store a ready profile (no items: the events only need its status)."""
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


def _post(**body: Any) -> dict[str, Any]:
    payload = {"name": "Exame março/2027", "exam_date": "2027-03-20", **body}
    return handlers.create_event(api_event(EXAMINER, body=payload), None)


def _create(**body: Any) -> dict[str, Any]:
    response = _post(**body)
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


def _listed(event_id: str) -> dict[str, Any]:
    listed = response_json(handlers.list_events(api_event(EXAMINER), None))
    return next(item for item in listed if item["id"] == event_id)


def _has_exams_everywhere(event_id: str) -> tuple[bool, bool, bool]:
    """``has_exams`` of ``GET /events/{id}``, of ``GET /events`` and of the batch read."""
    return (
        _get(event_id)["has_exams"],
        _listed(event_id)["has_exams"],
        event_repo.get_events([event_id])[event_id].has_exams,
    )


def _attend(event_id: str, student_id: str = "student-1") -> dict[str, Any]:
    """Confirm a real attendance (the transaction that adds 1 to ``exam_count``)."""
    if student_repo.get_student(student_id) is None:
        student_repo.create_student(replace(make_student(), id=student_id))
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student_id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _remove(event_id: str, student_id: str = "student-1") -> None:
    """Remove the attendance (RN020: the transaction that subtracts 1 from ``exam_count``)."""
    response = exam_handlers.remove_attendance(
        api_event(EXAMINER, path={"id": event_id, "student_id": student_id}), None
    )
    assert response["statusCode"] == 204, response["body"]


def _decide(event_id: str, student_id: str = "student-1") -> None:
    """Have the sensei fail the exam: it still counts, but is no longer in progress."""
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


def _assert_profile_locked(response: dict[str, Any]) -> None:
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": PROFILE_LOCKED}


# --- the mirror of the lock ------------------------------------------------


@pytest.mark.parametrize(
    ("item", "expected"),
    [
        ({}, False),
        ({EXAM_COUNT: Decimal(0)}, False),
        ({EXAM_COUNT: Decimal(1)}, True),
        ({EXAM_COUNT: Decimal(7)}, True),
    ],
)
def test_rn016_has_exams_is_the_count_of_the_lock(item: dict[str, Any], expected: bool) -> None:
    """``exam_count`` absent or zero passes ``NO_EXAMS_CONDITION``; any other value fails it."""
    assert item_has_exams(item) is expected
    count = int(item[EXAM_COUNT]) if EXAM_COUNT in item else None
    assert ExamCounters(exam_count=count, exam_removals=None).has_exams is expected


@pytest.mark.parametrize("to_main", [False, True], ids=["to-stored-profile", "to-main"])
@pytest.mark.parametrize("exam_count", [None, 0, 1, 2])
def test_rn016_has_exams_agrees_with_the_lock_for_every_stored_count(
    aws: None, exam_count: int | None, to_main: bool
) -> None:
    """The change of profile is refused by the write exactly when ``has_exams`` is true.

    Only the counter is set (``Exams`` stays empty), so the route's early query
    finds no exam and the answer comes from the write's condition alone, in
    the transaction (stored profile) and in the ``UpdateItem`` (main).
    """
    stored_profile = _store_profile("Perfil do Sensei")
    created = _create(profile_id=stored_profile) if to_main else _create()
    before = _stored(created["id"])["profile_id"]
    target = "main" if to_main else stored_profile
    if exam_count is not None:
        _set_exam_count(created["id"], exam_count)

    has_exams = _get(created["id"])["has_exams"]
    response = _put(created["id"], {"profile_id": target})

    assert has_exams is (exam_count not in (None, 0))
    assert _listed(created["id"])["has_exams"] is has_exams
    if has_exams:
        _assert_profile_locked(response)
        assert _stored(created["id"])["profile_id"] == before
    else:
        assert response["statusCode"] == 200, response["body"]
        assert response_json(response)["has_exams"] is False
        assert _stored(created["id"])["profile_id"] == target


# --- new event, attendance, removal ----------------------------------------


@pytest.mark.parametrize("stored_profile", [False, True], ids=["main", "stored-profile"])
def test_rn016_new_event_has_no_exams_in_post_get_and_list(aws: None, stored_profile: bool) -> None:
    body = {"profile_id": _store_profile("Perfil do Sensei")} if stored_profile else {}

    created = _create(**body)

    assert set(created) == EVENT_KEYS
    assert created["has_exams"] is False
    assert _has_exams_everywhere(created["id"]) == (False, False, False)
    assert _get(created["id"]) == created
    assert "has_exams" not in _stored(created["id"])


def test_rn016_event_has_exams_after_an_attendance(seeded: None) -> None:
    exam_event = _create()
    other = _create(name="Exame setembro/2027", exam_date="2027-09-25")

    _attend(exam_event["id"])

    assert _has_exams_everywhere(exam_event["id"]) == (True, True, True)
    assert _has_exams_everywhere(other["id"]) == (False, False, False)
    assert "has_exams" not in _stored(exam_event["id"])


def test_rn020_event_has_no_exams_after_removing_its_only_attendance(
    seeded: None, copy_invocations: CopyInvocations
) -> None:
    exam_event = _create()
    _attend(exam_event["id"])

    _remove(exam_event["id"])

    # The counter is still there, at zero: the condition passes, and so does has_exams.
    assert _stored(exam_event["id"])[EXAM_COUNT] == 0
    assert _has_exams_everywhere(exam_event["id"]) == (False, False, False)


def test_rn020_event_still_has_exams_after_removing_one_of_two(
    seeded: None, copy_invocations: CopyInvocations
) -> None:
    exam_event = _create()
    _attend(exam_event["id"], "student-1")
    _attend(exam_event["id"], "student-2")

    _remove(exam_event["id"], "student-1")

    assert _has_exams_everywhere(exam_event["id"]) == (True, True, True)


def test_rn016_has_exams_true_means_409_and_false_means_the_change_is_accepted(
    seeded: None, copy_invocations: CopyInvocations
) -> None:
    profile_id = _store_profile("Perfil do Sensei")
    exam_event = _create()
    _attend(exam_event["id"])

    locked = _get(exam_event["id"])["has_exams"]
    refused = _put(exam_event["id"], {"profile_id": profile_id})
    _remove(exam_event["id"])
    unlocked = _get(exam_event["id"])["has_exams"]
    accepted = _put(exam_event["id"], {"profile_id": profile_id})

    assert locked is True
    _assert_profile_locked(refused)
    assert unlocked is False
    assert accepted["statusCode"] == 200, accepted["body"]
    assert response_json(accepted)["has_exams"] is False
    assert _stored(exam_event["id"])["profile_id"] == profile_id


# --- events stored before the counter, and a stray attribute ----------------


def test_rn016_event_stored_without_exam_count_has_no_exams(aws: None) -> None:
    _events_table().put_item(
        Item={
            "id": "old-event",
            "name": "Exame antigo",
            "exam_date": "2026-06-13",
            "status": "CLOSED",
            "created_at": NOW,
            "updated_at": NOW,
        }
    )

    assert _has_exams_everywhere("old-event") == (False, False, False)
    assert event_repo.get_event("old-event").has_exams is False
    assert event_repo.list_all()[0].has_exams is False


@pytest.mark.parametrize(
    ("stray", "exam_count", "expected"), [(True, None, False), (False, 1, True)]
)
def test_rn016_has_exams_stored_by_hand_is_ignored(
    aws: None, stray: bool, exam_count: int | None, expected: bool
) -> None:
    """Only ``exam_count`` counts: an attribute ``has_exams`` in the item is not read."""
    item: dict[str, Any] = {
        "id": "odd-event",
        "name": "Exame",
        "exam_date": "2027-03-20",
        "status": "OPEN",
        "created_at": NOW,
        "updated_at": NOW,
        "has_exams": stray,
    }
    if exam_count is not None:
        item[EXAM_COUNT] = exam_count
    _events_table().put_item(Item=item)

    assert _has_exams_everywhere("odd-event") == (expected, expected, expected)


# --- has_exams in the body changes nothing ----------------------------------


@pytest.mark.parametrize("value", [True, False, None, "sim", 1, {"x": 1}])
def test_rn016_has_exams_in_the_post_body_is_ignored(aws: None, value: Any) -> None:
    created = _create(has_exams=value)

    assert created["has_exams"] is False
    assert _get(created["id"])["has_exams"] is False
    assert "has_exams" not in _stored(created["id"])


@pytest.mark.parametrize("value", [True, False, None, "sim"])
def test_rn016_has_exams_in_the_put_body_is_ignored(seeded: None, value: Any) -> None:
    profile_id = _store_profile("Perfil do Sensei")
    without_exams = _create()
    with_exams = _create(name="Exame setembro/2027", exam_date="2027-09-25")
    _attend(with_exams["id"])

    renamed = _put_ok(without_exams["id"], {"name": "Exame abril/2027", "has_exams": value})
    kept = _put_ok(with_exams["id"], {"name": "Exame outubro/2027", "has_exams": value})
    changed = _put(without_exams["id"], {"profile_id": profile_id, "has_exams": value})
    refused = _put(with_exams["id"], {"profile_id": profile_id, "has_exams": value})

    assert renamed["has_exams"] is False
    assert kept["has_exams"] is True
    assert changed["statusCode"] == 200, changed["body"]
    assert response_json(changed)["has_exams"] is False
    _assert_profile_locked(refused)
    assert _stored(without_exams["id"])["profile_id"] == profile_id
    assert _stored(with_exams["id"])["profile_id"] == "main"
    for event_id in (without_exams["id"], with_exams["id"]):
        assert "has_exams" not in _stored(event_id)


# --- the answer of PUT /events/{id} -------------------------------------------


@pytest.mark.parametrize("with_exams", [False, True], ids=["without-exams", "with-exams"])
@pytest.mark.parametrize(
    ("closed_before", "body"),
    [
        (False, {"name": "Exame abril/2027"}),
        (False, {"name": "Exame abril/2027", "status": "OPEN"}),
        (False, {"status": "CLOSED"}),
        (True, {"name": "Exame abril/2027", "status": "CLOSED"}),
        (True, {"status": "OPEN"}),
        (True, {}),
    ],
    ids=["rename-open", "rename-open-status", "close", "rename-closed", "reopen", "empty-closed"],
)
def test_rn016_put_answers_has_exams_in_every_kind_of_edit(
    seeded: None, with_exams: bool, closed_before: bool, body: dict[str, Any]
) -> None:
    exam_event = _create()
    if with_exams:
        _attend(exam_event["id"])
        _decide(exam_event["id"])  # decided: the event may be closed
    if closed_before:
        _put_ok(exam_event["id"], {"status": "CLOSED"})

    answer = _put_ok(exam_event["id"], body)

    assert set(answer) == EVENT_KEYS
    assert answer["has_exams"] is with_exams
    assert _get(exam_event["id"])["has_exams"] is with_exams
    assert "has_exams" not in _stored(exam_event["id"])


def test_rn016_put_answer_is_the_value_read_when_an_attendance_comes_in_between(
    aws: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Renaming: ``has_exams`` is the one read at the start, like the rest of the answer.

    An attendance between the read and the write makes it old; the next read
    has it, and the change of profile is still refused by the write.
    """
    profile_id = _store_profile("Perfil do Sensei")
    exam_event = _create()
    original = event_repo.save_open_event

    def attendance_in_between(*args: Any, **kwargs: Any) -> bool:
        _set_exam_count(exam_event["id"], 1)
        return original(*args, **kwargs)

    monkeypatch.setattr(event_repo, "save_open_event", attendance_in_between)

    answer = _put_ok(exam_event["id"], {"name": "Exame abril/2027"})

    assert answer["has_exams"] is False
    assert _get(exam_event["id"])["has_exams"] is True
    _assert_profile_locked(_put(exam_event["id"], {"profile_id": profile_id}))


def test_rn016_put_answer_after_a_change_of_profile_has_no_exams(
    aws: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The read saw an exam, removed before the write: the write's condition says none."""
    profile_id = _store_profile("Perfil do Sensei")
    exam_event = _create()
    _set_exam_count(exam_event["id"], 1)
    original = exam_repo.event_has_exams

    def removal_in_between(event_id: str) -> bool:
        _set_exam_count(event_id, 0)
        return original(event_id)

    monkeypatch.setattr(exam_repo, "event_has_exams", removal_in_between)

    answer = _put_ok(exam_event["id"], {"profile_id": profile_id})

    assert answer["has_exams"] is False
    assert _get(exam_event["id"])["has_exams"] is False
    assert _stored(exam_event["id"])["profile_id"] == profile_id


def test_rn016_put_answer_when_closing_is_the_count_the_write_held(
    aws: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Closing reads the counters again before the write, conditioned on them: that value."""
    exam_event = _create()
    original = event_repo.get_exam_counters

    def decided_exam_in_between(event_id: str) -> ExamCounters:
        # An attendance already decided: counted, but not in progress.
        _set_exam_count(event_id, 1)
        return original(event_id)

    monkeypatch.setattr(event_repo, "get_exam_counters", decided_exam_in_between)

    answer = _put_ok(exam_event["id"], {"status": "CLOSED"})

    assert answer["status"] == "CLOSED"
    assert answer["has_exams"] is True
    assert _get(exam_event["id"])["has_exams"] is True


# --- POST /events/{id}/close and the exam sheet -------------------------------


def test_rn020_close_removing_the_only_attendance_answers_no_exams(
    exam_scenario: None, copy_invocations: CopyInvocations
) -> None:
    before = _get(SCENARIO_EVENT_ID)["has_exams"]

    closed = _close_removing(SCENARIO_EVENT_ID, [SCENARIO_STUDENT_ID])

    assert before is True
    assert set(closed["event"]) == EVENT_KEYS
    assert closed["event"]["status"] == "CLOSED"
    assert closed["event"]["has_exams"] is False
    assert _get(SCENARIO_EVENT_ID)["has_exams"] is False


def test_rn020_close_removing_keeps_has_exams_with_a_decided_exam(
    exam_scenario: None, copy_invocations: CopyInvocations
) -> None:
    _attend(SCENARIO_EVENT_ID, SCENARIO_OTHER_STUDENT_ID)
    _decide(SCENARIO_EVENT_ID, SCENARIO_OTHER_STUDENT_ID)

    closed = _close_removing(SCENARIO_EVENT_ID, [SCENARIO_STUDENT_ID])

    assert closed["event"]["has_exams"] is True
    assert _get(SCENARIO_EVENT_ID)["has_exams"] is True


def test_rn016_close_with_an_empty_list_keeps_an_event_without_exams(
    exam_scenario: None, copy_invocations: CopyInvocations
) -> None:
    closed = _close_removing(SCENARIO_EMPTY_EVENT_ID, [])

    assert closed["removed_count"] == 0
    assert closed["event"]["has_exams"] is False
    assert "has_exams" not in _stored(SCENARIO_EMPTY_EVENT_ID)


def test_rn016_exam_sheet_event_has_exams(exam_scenario: None) -> None:
    response = exam_handlers.get_exam_sheet(
        api_event(EXAMINER, path={"id": SCENARIO_EVENT_ID, "student_id": SCENARIO_STUDENT_ID}),
        None,
    )

    assert response["statusCode"] == 200, response["body"]
    event = response_json(response)["event"]
    assert set(event) == EVENT_KEYS
    assert event["has_exams"] is True
