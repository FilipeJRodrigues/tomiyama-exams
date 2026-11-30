"""Closing an event with exams in progress is refused (RN008a, RN016; decision of 2026-11-30, #198).

Only the passage from ``OPEN`` to ``CLOSED`` in ``PUT /events/{id}`` is
checked: every exam of the event still ``IN_PROGRESS`` counts, old ones
without the student's marker included, from a strongly consistent query. The
write is conditioned on the ``exam_count`` read before that count, so an
attendance in between refuses it. Resending ``CLOSED`` for a closed event
(renaming it) and reopening are still accepted; the profile's 409 comes first.
The renaming of a closed event is written only while it is still closed, and
both writes retry while a transaction holds the event item, answering 409
"try again" if it persists.
"""

import os
from collections.abc import Callable
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from conftest import (
    DYNAMODB_WRITES,
    EXAMINER,
    DynamoStub,
    api_event,
    assert_service_busy,
    belt_id,
    dynamodb_snapshot,
    dynamodb_tables_of,
    make_student,
    response_json,
    throttle_dynamodb,
)

from domain import dates
from domain import requirement_profiles as profile_rules
from domain.errors import ConflictError
from domain.events import (
    MSG_EVENT_NOT_FOUND,
    MSG_EVENT_PROFILE_LOCKED,
    MSG_EVENT_TRY_AGAIN,
    EventStatus,
    ExamEvent,
    ensure_can_close,
    is_closing,
)
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import requirement_profiles as profile_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, table

NOW = "2026-11-30T12:00:00+00:00"
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
ONE = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture
def students(seeded: None) -> list[Student]:
    """``EVENT`` open, the sensei set and two eligible students."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    event_repo.create_event(EVENT)
    created = []
    for index, name in enumerate(("Ana", "Bia"), start=1):
        student = replace(make_student(), id=f"student-{index}", full_name=name)
        student_repo.create_student(student)
        created.append(student)
    return created


def _attend(student: Student) -> None:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]


def _decide(student: Student) -> None:
    response = exam_handlers.decide_exam(
        api_event(
            SENSEI, path={"id": EVENT.id, "student_id": student.id}, body={"result": "FAILED"}
        ),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def _put(body: dict[str, Any]) -> dict[str, Any]:
    return event_handlers.update_event(api_event(EXAMINER, path={"id": EVENT.id}, body=body), None)


def _close(name: str = EVENT.name) -> dict[str, Any]:
    return _put({"name": name, "status": "CLOSED"})


def _event_item() -> dict[str, Any]:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True)["Item"]


def _legacy_exam(student: Student, status: str = "IN_PROGRESS") -> None:
    """An exam written before the marker and the counter: no marker, no ``exam_count``."""
    table(EXAMS_TABLE_ENV).put_item(
        Item={
            "id": f"exam-legacy-{student.id}",
            "event_id": EVENT.id,
            "student_id": student.id,
            "target_belt_id": belt_id("Cinza/Azul"),
            "kind": "BELT",
            "status": status,
            "created_by": EXAMINER.sub,
            "created_at": NOW,
        }
    )


def _before_first_event_write(
    monkeypatch: pytest.MonkeyPatch, action: Callable[[], None]
) -> list[str]:
    """Run ``action`` right before the first write touching ``Events``."""
    events_table = os.environ[EVENTS_TABLE_ENV]
    triggered: list[str] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not triggered
            and operation_name in DYNAMODB_WRITES
            and events_table in dynamodb_tables_of(api_params)
        ):
            triggered.append(operation_name)
            action()
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return triggered


# --- domain -------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("before", "after", "closing"),
    [
        (EventStatus.OPEN, EventStatus.CLOSED, True),
        (EventStatus.CLOSED, EventStatus.CLOSED, False),
        (EventStatus.CLOSED, EventStatus.OPEN, False),
        (EventStatus.OPEN, EventStatus.OPEN, False),
    ],
)
def test_rn016_only_open_to_closed_is_closing(
    before: EventStatus, after: EventStatus, closing: bool
) -> None:
    assert is_closing(replace(EVENT, status=before), replace(EVENT, status=after)) is closing


def test_rn016_ensure_can_close_counts_the_students() -> None:
    ensure_can_close(0)
    with pytest.raises(ConflictError) as one:
        ensure_can_close(1)
    with pytest.raises(ConflictError) as three:
        ensure_can_close(3)

    assert one.value.message == ONE
    assert three.value.message == (
        "Não é possível encerrar o evento com exames em andamento."
        " Decida ou remova a presença de 3 alunos primeiro."
    )


# --- route ----------------------------------------------------------------------------


def test_rn016_close_after_deciding_works(students: list[Student]) -> None:
    _attend(students[0])
    refused = _close()
    _decide(students[0])

    closed = _close()

    assert refused["statusCode"] == 409, refused["body"]
    assert response_json(refused) == {"message": ONE}
    assert closed["statusCode"] == 200, closed["body"]
    assert _event_item()["status"] == "CLOSED"


def test_rn016_old_exam_without_marker_nor_counter_blocks_the_closing(
    students: list[Student],
) -> None:
    _legacy_exam(students[0])
    _legacy_exam(students[1], status="APPROVED")
    before = _event_item()

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": ONE}
    assert _event_item() == before


def test_rn016_old_decided_exams_without_counter_do_not_block(students: list[Student]) -> None:
    _legacy_exam(students[0], status="FAILED")

    response = _close()

    assert response["statusCode"] == 200, response["body"]
    assert _event_item()["status"] == "CLOSED"


def test_rn016_renaming_a_closed_event_with_exams_in_progress_still_works(
    students: list[Student],
) -> None:
    """Old data: an event closed before #198 with an exam in progress."""
    _attend(students[0])
    event_repo.save_event(replace(EVENT, status=EventStatus.CLOSED))

    response = _close("Exame março/2027 (antigo)")

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["status"], stored["name"]) == ("CLOSED", "Exame março/2027 (antigo)")


def test_rn016_profile_refusal_comes_before_the_closing_refusal(
    students: list[Student],
) -> None:
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id="profile-1",
            name="Perfil do Sensei",
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready("profile-1", NOW, 0, 0)
    _attend(students[0])
    before = dynamodb_snapshot()

    response = _put({"name": EVENT.name, "status": "CLOSED", "profile_id": "profile-1"})

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_PROFILE_LOCKED}
    assert dynamodb_snapshot() == before


def test_rn016_invalid_body_is_400_before_the_closing_refusal(students: list[Student]) -> None:
    _attend(students[0])
    before = _event_item()

    response = _put({"name": "", "status": "CLOSED"})

    assert response["statusCode"] == 400, response["body"]
    assert _event_item() == before


def test_rn016_counter_changed_without_exam_in_progress_is_try_again(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """An attendance and its decision land between the count and the write."""

    def attend_and_decide() -> None:
        _attend(students[0])
        _decide(students[0])

    before = _event_item()
    triggered = _before_first_event_write(monkeypatch, attend_and_decide)

    response = _close("Exame março/2027 (editado)")

    assert triggered
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    stored = _event_item()
    assert (stored["status"], stored["name"], stored["updated_at"]) == (
        "OPEN",
        before["name"],
        before["updated_at"],
    )
    assert stored["exam_count"] == 1
    # Repeated, it is written.
    assert _close("Exame março/2027 (editado)")["statusCode"] == 200
    assert _event_item()["status"] == "CLOSED"


def test_rn016_event_deleted_before_the_closing_write_is_404(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    triggered = _before_first_event_write(
        monkeypatch, lambda: table(EVENTS_TABLE_ENV).delete_item(Key={"id": EVENT.id})
    )

    response = _close()

    assert triggered
    assert response["statusCode"] == 404, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_NOT_FOUND}
    assert table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}).get("Item") is None


def test_rn016_closing_counts_with_a_strongly_consistent_query(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    exams_table = os.environ[EXAMS_TABLE_ENV]
    queries: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def recording(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "Query" and api_params.get("TableName") == exams_table:
            queries.append(dict(api_params))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", recording)

    assert _close()["statusCode"] == 200

    assert queries
    assert all(query.get("ConsistentRead") is True for query in queries)
    assert all("IndexName" not in query for query in queries)


def test_rn016_throttled_count_is_503_and_writes_nothing(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(students[0])
    _decide(students[0])
    before = dynamodb_snapshot()
    stub = throttle_dynamodb(monkeypatch, "Query", EXAMS_TABLE_ENV)

    response = _close()
    stub.active = False

    assert_service_busy(response, stub)
    assert dynamodb_snapshot() == before


# --- edit of an event already closed (renaming an old event) ---------------------------


def _closed_before() -> None:
    """``EVENT`` stored as closed (e.g. closed after every exam was decided)."""
    event_repo.save_event(replace(EVENT, status=EventStatus.CLOSED))


def test_rn016_renaming_closed_event_reopened_meanwhile_is_try_again(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Another examiner reopens it between the read and the write, with no attendance yet."""
    _closed_before()

    def reopen() -> None:
        assert _put({"name": EVENT.name, "status": "OPEN"})["statusCode"] == 200

    triggered = _before_first_event_write(monkeypatch, reopen)

    response = _close("Exame março/2027 (antigo)")

    assert triggered
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    stored = _event_item()
    assert (stored["status"], stored["name"]) == ("OPEN", EVENT.name)
    # Repeated, it is the closing of an open event without exams: written.
    assert _close("Exame março/2027 (antigo)")["statusCode"] == 200
    stored = _event_item()
    assert (stored["status"], stored["name"]) == ("CLOSED", "Exame março/2027 (antigo)")


def test_rn016_renaming_closed_event_deleted_meanwhile_is_404(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    _closed_before()
    triggered = _before_first_event_write(
        monkeypatch, lambda: table(EVENTS_TABLE_ENV).delete_item(Key={"id": EVENT.id})
    )

    response = _close("Exame março/2027 (antigo)")

    assert triggered
    assert response["statusCode"] == 404, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_NOT_FOUND}
    assert table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}).get("Item") is None


def test_rn016_renaming_closed_event_throttled_is_503_and_writes_nothing(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    _closed_before()
    before = dynamodb_snapshot()
    stub = throttle_dynamodb(monkeypatch, "UpdateItem", EVENTS_TABLE_ENV)

    response = _close("Exame março/2027 (antigo)")
    stub.active = False

    assert_service_busy(response, stub)
    assert dynamodb_snapshot() == before


# --- a transaction holding the event item -----------------------------------------------


def _held_by_transactions(monkeypatch: pytest.MonkeyPatch, times: int | None) -> DynamoStub:
    """Answer the edit's ``UpdateItem`` on ``Events`` with ``TransactionConflictException``.

    What DynamoDB answers while a transaction (an attendance, a marking) holds
    the event item; botocore does not retry it. The first ``times`` writes
    get it, then moto answers; None: every write. No wait between attempts.
    """
    monkeypatch.setattr(event_repo.time, "sleep", lambda seconds: None)
    remaining = [times]

    def held(_params: dict[str, Any]) -> bool:
        if remaining[0] is None:
            return True
        if remaining[0] <= 0:
            return False
        remaining[0] -= 1
        return True

    return throttle_dynamodb(
        monkeypatch,
        "UpdateItem",
        EVENTS_TABLE_ENV,
        code="TransactionConflictException",
        matches=held,
    )


@pytest.mark.parametrize("closed_before", [False, True], ids=["encerrar", "renomear-encerrado"])
def test_rn016_closed_event_write_retries_while_a_transaction_holds_it(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, closed_before: bool
) -> None:
    if closed_before:
        _closed_before()
    stub = _held_by_transactions(monkeypatch, times=event_repo._MAX_ATTEMPTS - 1)

    response = _close("Exame março/2027 (fim)")

    assert response["statusCode"] == 200, response["body"]
    assert len(stub.calls) == event_repo._MAX_ATTEMPTS - 1
    stored = _event_item()
    assert (stored["status"], stored["name"]) == ("CLOSED", "Exame março/2027 (fim)")


@pytest.mark.parametrize("closed_before", [False, True], ids=["encerrar", "renomear-encerrado"])
def test_rn016_closed_event_write_held_on_every_attempt_is_try_again(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, closed_before: bool
) -> None:
    """No exam in progress: the recount finds none, and the request may be repeated."""
    if closed_before:
        _closed_before()
    before = dynamodb_snapshot()
    stub = _held_by_transactions(monkeypatch, times=None)

    response = _close("Exame março/2027 (fim)")
    stub.active = False

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    assert len(stub.calls) == event_repo._MAX_ATTEMPTS
    assert dynamodb_snapshot() == before
