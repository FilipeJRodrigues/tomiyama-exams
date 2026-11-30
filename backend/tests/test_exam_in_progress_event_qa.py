"""QA coverage of #198: what the backend tests left out and already works.

- ``exam_in_progress`` only in the list: ``POST`` and ``PUT /students/{id}``
  (examiner and guardian) answer without it, as ``GET /students/{id}``;
- ``exam_in_progress_event_id`` survives every edit of the student (guardian,
  examiner, deactivation, refused graduation change), so the list and the
  refused attendance still name the event; the decision in an event closed
  before #198 removes it with the marker (RN005, RN008a);
- throttling that outlasted botocore's retries on the new reads answers 503 and
  writes nothing: the events of ``GET /students`` (``BatchGetItem``, also with
  keys left unprocessed), the ``by_student`` index of an old marker, the
  re-reads of the refused attendance, and the closing's ``exam_count`` read,
  write and re-read after a failed condition (RN016);
- the closing's refusals that come before any count: 401, 403, 404 and 400,
  with no query in ``Exams`` and nothing written.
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
    GUARDIAN,
    api_event,
    assert_service_busy,
    dynamodb_snapshot,
    dynamodb_tables_of,
    leave_batch_unprocessed,
    make_student,
    response_json,
    throttle_dynamodb,
)

from domain import dates
from domain.events import EventStatus, ExamEvent
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import events as event_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import (
    EVENTS_TABLE_ENV,
    EXAM_IN_PROGRESS,
    EXAM_IN_PROGRESS_EVENT,
    EXAMS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    table,
)

NOW = "2026-11-30T12:00:00+00:00"
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
MARCH = ExamEvent("event-march", "Exame março/2027", date(2027, 3, 1), EventStatus.OPEN, NOW, NOW)
JUNE = ExamEvent("event-june", "Exame junho/2027", date(2027, 6, 19), EventStatus.OPEN, NOW, NOW)
NAMED_MARCH = (
    "O aluno já tem um exame em andamento no evento Exame março/2027 (01/03/2027)."
    " Decida esse exame ou remova a presença primeiro."
)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture
def ana(seeded: None) -> Student:
    """MARCH and JUNE open, the sensei set; Ana (``GUARDIAN``'s), eligible on both."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    event_repo.create_event(MARCH)
    event_repo.create_event(JUNE)
    student = replace(make_student(), id="student-ana", full_name="Ana")
    student_repo.create_student(student)
    return student


def _confirm(event_id: str, student: Student) -> dict[str, Any]:
    return exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )


def _attend(event_id: str, student: Student) -> str:
    response = _confirm(event_id, student)
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)["id"]


def _put_event(event_id: str, body: dict[str, Any], user: User | None = EXAMINER) -> dict[str, Any]:
    return event_handlers.update_event(api_event(user, path={"id": event_id}, body=body), None)


def _event_item(event_id: str) -> dict[str, Any]:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": event_id}, ConsistentRead=True)["Item"]


def _student_item(student_id: str) -> dict[str, Any]:
    return table(STUDENTS_TABLE_ENV).get_item(Key={"id": student_id}, ConsistentRead=True)["Item"]


def _list(user: User = EXAMINER) -> dict[str, Any]:
    return student_handlers.list_students(api_event(user), None)


def _view(student_id: str, user: User = EXAMINER) -> dict[str, Any]:
    response = _list(user)
    assert response["statusCode"] == 200, response["body"]
    return next(view for view in response_json(response) if view["id"] == student_id)


def _student_body(student: Student, **changes: Any) -> dict[str, Any]:
    return {
        "full_name": student.full_name,
        "birth_date": student.birth_date.isoformat(),
        "current_belt_id": student.current_belt_id,
        "current_belt_since": student.current_belt_since.isoformat(),
        "stripes": student.stripes,
        "federation_id": None,
        "active": True,
        **changes,
    }


def _to_legacy(student_id: str) -> None:
    """Drop the event id of the marker, as markers written before #198 are."""
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": student_id}, UpdateExpression=f"REMOVE {EXAM_IN_PROGRESS_EVENT}"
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


# --- The field is only in the list -------------------------------------------------------


def test_rn005_post_and_put_student_answer_without_the_field(ana: Student) -> None:
    _attend(MARCH.id, ana)

    for user in (EXAMINER, GUARDIAN):
        put = student_handlers.update_student(
            api_event(user, path={"id": ana.id}, body=_student_body(ana, full_name="Ana Clara")),
            None,
        )
        assert put["statusCode"] == 200, put["body"]
        assert "exam_in_progress" not in response_json(put)
    post = student_handlers.create_student(
        api_event(GUARDIAN, body=_student_body(ana, full_name="Bia")), None
    )
    assert post["statusCode"] == 201, post["body"]
    assert "exam_in_progress" not in response_json(post)


# --- The marker's event survives the edits and leaves with the decision ------------------


def test_rn005_marker_event_survives_every_edit_of_the_student(ana: Student) -> None:
    exam_id = _attend(MARCH.id, ana)
    edits = [
        (GUARDIAN, {"full_name": "Ana Clara", "federation_id": "FPJ-1"}),
        (EXAMINER, {"active": False}),
        (EXAMINER, {"active": True, "federation_id": None}),
    ]

    for user, changes in edits:
        put = student_handlers.update_student(
            api_event(user, path={"id": ana.id}, body=_student_body(ana, **changes)), None
        )
        assert put["statusCode"] == 200, put["body"]
        stored = _student_item(ana.id)
        assert (stored[EXAM_IN_PROGRESS], stored[EXAM_IN_PROGRESS_EVENT]) == (exam_id, MARCH.id)
    refused = student_handlers.update_student(
        api_event(EXAMINER, path={"id": ana.id}, body=_student_body(ana, stripes=ana.stripes + 1)),
        None,
    )

    assert refused["statusCode"] == 409, refused["body"]
    stored = _student_item(ana.id)
    assert (stored[EXAM_IN_PROGRESS], stored[EXAM_IN_PROGRESS_EVENT]) == (exam_id, MARCH.id)
    assert _view(ana.id)["exam_in_progress"]["event_name"] == MARCH.name
    response = _confirm(JUNE.id, ana)
    assert (response["statusCode"], response_json(response)) == (409, {"message": NAMED_MARCH})


def test_rn008a_decision_in_event_closed_before_198_removes_the_marker_event(
    ana: Student,
) -> None:
    _attend(MARCH.id, ana)
    # Closed with the exam in progress, as the route allowed before #198.
    event_repo.save_event(replace(MARCH, status=EventStatus.CLOSED))

    decided = exam_handlers.decide_exam(
        api_event(SENSEI, path={"id": MARCH.id, "student_id": ana.id}, body={"result": "FAILED"}),
        None,
    )

    assert decided["statusCode"] == 200, decided["body"]
    stored = _student_item(ana.id)
    assert EXAM_IN_PROGRESS not in stored
    assert EXAM_IN_PROGRESS_EVENT not in stored
    assert _view(ana.id)["exam_in_progress"] is None
    _attend(JUNE.id, ana)
    assert _student_item(ana.id)[EXAM_IN_PROGRESS_EVENT] == JUNE.id


# --- 503 on the new reads of GET /students ---------------------------------------------


@pytest.mark.parametrize("user", [EXAMINER, GUARDIAN], ids=["examinador", "responsavel"])
def test_rn005_list_with_events_read_throttled_is_503(
    ana: Student, monkeypatch: pytest.MonkeyPatch, user: User
) -> None:
    _attend(MARCH.id, ana)
    stub = throttle_dynamodb(monkeypatch, "BatchGetItem", EVENTS_TABLE_ENV)

    assert_service_busy(_list(user), stub)


def test_rn005_list_with_events_left_unprocessed_is_503(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(MARCH.id, ana)
    stub = leave_batch_unprocessed(monkeypatch, EVENTS_TABLE_ENV, times=None)

    assert_service_busy(_list(), stub)


def test_rn005_list_with_events_unprocessed_once_reads_them_again(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(MARCH.id, ana)
    stub = leave_batch_unprocessed(monkeypatch, EVENTS_TABLE_ENV, times=1)

    view = _view(ana.id)

    assert len(stub.calls) == 1
    assert view["exam_in_progress"]["event_name"] == MARCH.name


def test_rn005_list_with_old_marker_index_throttled_is_503(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(MARCH.id, ana)
    _to_legacy(ana.id)
    stub = throttle_dynamodb(
        monkeypatch,
        "Query",
        EXAMS_TABLE_ENV,
        matches=lambda params: params.get("IndexName") == "by_student",
    )

    assert_service_busy(_list(), stub)


# --- 503 on the re-reads of the refused attendance ---------------------------------------


@pytest.mark.parametrize(
    ("operation", "table_env", "legacy"),
    [
        ("GetItem", STUDENTS_TABLE_ENV, False),
        ("GetItem", EXAMS_TABLE_ENV, False),
        ("GetItem", EVENTS_TABLE_ENV, False),
        ("Query", EXAMS_TABLE_ENV, True),
    ],
    ids=["aluno", "exame", "evento", "indice-do-marcador-antigo"],
)
def test_rn005_refusal_reread_throttled_is_503_and_writes_nothing(
    ana: Student,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
    table_env: str,
    legacy: bool,
) -> None:
    _attend(MARCH.id, ana)
    if legacy:
        _to_legacy(ana.id)
    before = dynamodb_snapshot()
    # Switched on only once the attendance's transaction was refused.
    stub = throttle_dynamodb(monkeypatch, operation, table_env, active=False)
    original = BaseClient._make_api_call

    def switch_on(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        try:
            return original(self, operation_name, api_params)
        finally:
            if operation_name == "TransactWriteItems":
                stub.active = True

    monkeypatch.setattr(BaseClient, "_make_api_call", switch_on)

    response = _confirm(JUNE.id, ana)
    stub.active = False

    assert_service_busy(response, stub)
    assert dynamodb_snapshot() == before


# --- 503 on the closing's read, write and re-read (RN016) -------------------------------


@pytest.mark.parametrize(
    ("operation", "matches"),
    [
        ("GetItem", lambda params: params.get("ProjectionExpression") is not None),
        ("UpdateItem", lambda params: True),
    ],
    ids=["leitura-do-exam_count", "gravacao"],
)
def test_rn016_closing_throttled_is_503_and_writes_nothing(
    ana: Student, monkeypatch: pytest.MonkeyPatch, operation: str, matches: Any
) -> None:
    before = dynamodb_snapshot()
    stub = throttle_dynamodb(monkeypatch, operation, EVENTS_TABLE_ENV, matches=matches)

    response = _put_event(MARCH.id, {"name": "Exame março/2027 (fim)", "status": "CLOSED"})
    stub.active = False

    assert_service_busy(response, stub)
    assert dynamodb_snapshot() == before


def test_rn016_closing_reread_after_refused_write_throttled_is_503(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The attendance lands before the write; the re-read of the event is throttled."""
    stub = throttle_dynamodb(
        monkeypatch,
        "GetItem",
        EVENTS_TABLE_ENV,
        matches=lambda params: "ProjectionExpression" not in params,
        active=False,
    )

    def attend_then_throttle() -> None:
        _attend(MARCH.id, ana)
        stub.active = True

    triggered = _before_first_event_write(monkeypatch, attend_then_throttle)

    response = _put_event(MARCH.id, {"name": "Exame março/2027 (fim)", "status": "CLOSED"})
    stub.active = False

    assert triggered
    assert_service_busy(response, stub)
    stored = _event_item(MARCH.id)
    assert (stored["status"], stored["name"]) == ("OPEN", MARCH.name)


# --- Refusals of the closing that come before the count ---------------------------------


def test_rn016_closing_refusals_before_the_count_read_no_exam(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(MARCH.id, ana)
    before = _event_item(MARCH.id)
    exams_table = os.environ[EXAMS_TABLE_ENV]
    queries: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def recording(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "Query" and api_params.get("TableName") == exams_table:
            queries.append(dict(api_params))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", recording)
    body = {"name": "Exame março/2027 (fim)", "status": "CLOSED"}

    responses = {
        401: _put_event(MARCH.id, body, user=None),
        403: _put_event(MARCH.id, body, user=GUARDIAN),
        404: _put_event("event-missing", body),
    }
    invalid = [
        _put_event(MARCH.id, {**body, "exam_date": "2027-03-02"}),
        _put_event(MARCH.id, {**body, "status": "FECHADO"}),
    ]

    for status, response in responses.items():
        assert response["statusCode"] == status, response["body"]
    for response in invalid:
        assert response["statusCode"] == 400, response["body"]
    assert queries == []
    assert _event_item(MARCH.id) == before
