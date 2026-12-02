"""Marks of each exam in progress in the event's exam list (RN016, RN020, card #211).

``GET /events/{id}/exams?include=marked_count``: the window "Encerrar evento e
remover presenças" (§ 6.5) shows, before the examiner confirms, the name and
the number of marks of each student whose exam is still in progress. With the
parameter, each exam in progress has ``marked_count`` (the marks of the exam,
the same number as ``summary.THEORY.marked + summary.PRACTICE.marked`` of its
sheet) and each decided exam ``marked_count`` null; the exams are read
strongly consistent, and each exam in progress costs one strongly consistent
``Query`` with ``Select="COUNT"`` in ``Answers`` (every page summed). Without
the parameter the route is exactly as before #211. Any other ``include`` is a
400; throttling that persisted in any read is the 503 of the policy.
"""

import os
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from conftest import (
    EXAMINER,
    GUARDIAN,
    MASTER,
    CopyInvocations,
    api_event,
    assert_service_busy,
    belt_id,
    dynamodb_tables_of,
    leave_batch_unprocessed,
    make_student,
    response_json,
    throttle_dynamodb,
)

from domain import dates
from domain.answers import ExamAnswer
from domain.events import EventStatus, ExamEvent
from domain.exams import MSG_EVENT_NOT_FOUND, Exam
from domain.requirements import Requirement, RequirementKind
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import exams as exam_handlers
from repository import answers as answer_repo
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirements as requirement_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.answers import REMOVALS_PARTITION
from repository.tables import (
    ANSWERS_TABLE_ENV,
    EVENTS_TABLE_ENV,
    EXAMS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    table,
)

NOW = "2026-12-02T12:00:00+00:00"
TODAY = date(2026, 12, 2)
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
EVENT = ExamEvent("event-a", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
OTHER_EVENT = ExamEvent(
    "event-b", "Exame setembro/2027", date(2027, 9, 25), EventStatus.OPEN, NOW, NOW
)
TARGET = belt_id("Cinza/Azul")
ITEMS = tuple(
    Requirement(
        f"item-{index}",
        TARGET,
        RequirementKind.THEORY if index <= 3 else RequirementKind.PRACTICE,
        "Categoria",
        f"Item {index}",
        None,
        index,
    )
    for index in range(1, 6)
)
INCLUDE = {"include": "marked_count"}
MSG_INVALID_INCLUDE = "Parâmetro include: use marked_count"
# Fields of each exam of the list before #211: the exam and the student's name.
EXAM_FIELDS = {
    "id",
    "event_id",
    "student_id",
    "target_belt_id",
    "kind",
    "status",
    "decided_by_id",
    "decided_at",
    "notes",
    "created_by",
    "created_at",
    "source_belt_id",
    "source_belt_since",
    "source_stripes",
    "student_name",
}


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture
def students(seeded: None, copy_invocations: CopyInvocations) -> list[Student]:
    """Two open events, the sensei, 3 theory and 2 practice items of Cinza/Azul, Ana, Bia, Caio."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    for exam_event in (EVENT, OTHER_EVENT):
        event_repo.create_event(exam_event)
    for item in ITEMS:
        requirement_repo.create_requirement(item)
    created = []
    for index, name in enumerate(("Caio", "Ana", "Bia"), start=1):
        student = replace(make_student(), id=f"student-{index}", full_name=name)
        student_repo.create_student(student)
        created.append(student)
    return sorted(created, key=lambda student: student.full_name)


# --- helpers ----------------------------------------------------------------------------


def _path(student: Student, event_id: str = EVENT.id) -> dict[str, str]:
    return {"id": event_id, "student_id": student.id}


def _attend(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _mark(student: Student, items: tuple[Requirement, ...], event_id: str = EVENT.id) -> None:
    for item in items:
        response = exam_handlers.mark_answer(
            api_event(
                EXAMINER,
                path={**_path(student, event_id), "requirement_id": item.id},
                body={"correct": item.id != ITEMS[0].id},
            ),
            None,
        )
        assert response["statusCode"] == 200, response["body"]


def _decide(student: Student) -> None:
    response = exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student), body={"result": "FAILED"}), None
    )
    assert response["statusCode"] == 200, response["body"]


def _remove(student: Student) -> None:
    response = exam_handlers.remove_attendance(api_event(EXAMINER, path=_path(student)), None)
    assert response == {"statusCode": 204}


def _list(
    query: dict[str, str] | None = INCLUDE, user: User | None = EXAMINER, event_id: str = EVENT.id
) -> dict[str, Any]:
    return exam_handlers.list_event_exams(api_event(user, path={"id": event_id}, query=query), None)


def _listed(query: dict[str, str] | None = INCLUDE) -> list[dict[str, Any]]:
    response = _list(query)
    assert response["statusCode"] == 200, response["body"]
    return response_json(response)


def _sheet_marked(student: Student) -> int:
    sheet = exam_handlers.get_exam_sheet(api_event(EXAMINER, path=_path(student)), None)
    summary = response_json(sheet)["summary"]
    return summary["THEORY"]["marked"] + summary["PRACTICE"]["marked"]


def _record_calls(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str, dict[str, Any]]]:
    """(operation, table, parameters) of every DynamoDB call, in order."""
    recorded: list[tuple[str, str, dict[str, Any]]] = []
    names = {
        os.environ[env]: env
        for env in (ANSWERS_TABLE_ENV, EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, STUDENTS_TABLE_ENV)
    }
    original = BaseClient._make_api_call

    def recording(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        for name in sorted(dynamodb_tables_of(api_params)):
            recorded.append((operation_name, names.get(name, name), dict(api_params)))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", recording)
    return recorded


def _count_queries(recorded: list[tuple[str, str, dict[str, Any]]]) -> list[dict[str, Any]]:
    return [
        params
        for operation, env, params in recorded
        if (operation, env) == ("Query", ANSWERS_TABLE_ENV)
    ]


# --- the number of marks ------------------------------------------------------------------


def test_rn020_list_exams_marked_count_of_each_exam_in_progress(students: list[Student]) -> None:
    ana, bia, caio = students
    for student in students:
        _attend(student)
    _mark(ana, ITEMS)  # 3 theory and 2 practice, one of them wrong
    _mark(bia, ITEMS[2:4])  # 1 theory and 1 practice
    _mark(caio, ITEMS[:2])
    _decide(caio)

    listed = _listed()

    assert [view["student_name"] for view in listed] == ["Ana", "Bia", "Caio"]
    assert [view["marked_count"] for view in listed] == [5, 2, None]
    assert [view["status"] for view in listed] == ["IN_PROGRESS", "IN_PROGRESS", "FAILED"]
    # The same number as the sheet's "marcados" of both kinds (wrong marks count too).
    assert [_sheet_marked(student) for student in (ana, bia)] == [5, 2]
    # Every other field is the one of the list without the parameter.
    assert all(set(view) == EXAM_FIELDS | {"marked_count"} for view in listed)
    plain = _listed(None)
    assert [{**view, "marked_count": None} for view in plain] == [
        {**view, "marked_count": None} for view in listed
    ]


def test_rn020_list_exams_marked_count_zero_without_marks(students: list[Student]) -> None:
    ana = students[0]
    _attend(ana)

    assert [view["marked_count"] for view in _listed()] == [0]


def test_rn020_list_exams_marked_count_after_unmarking(students: list[Student]) -> None:
    ana = students[0]
    _attend(ana)
    _mark(ana, ITEMS[:3])
    response = exam_handlers.unmark_answer(
        api_event(EXAMINER, path={**_path(ana), "requirement_id": ITEMS[0].id}), None
    )
    assert response["statusCode"] == 200

    assert [view["marked_count"] for view in _listed()] == [2]


def test_rn020_list_exams_marked_count_decided_exams_are_null_and_not_read(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    for student in students:
        _attend(student)
        _mark(student, ITEMS[:1])
        _decide(student)
    recorded = _record_calls(monkeypatch)

    listed = _listed()

    assert [view["marked_count"] for view in listed] == [None, None, None]
    # Decided exams cost nothing in Answers.
    assert _count_queries(recorded) == []


def test_rn020_list_exams_marked_count_only_of_the_event(students: list[Student]) -> None:
    ana, bia, _ = students
    _attend(ana)
    _attend(bia, OTHER_EVENT.id)
    _mark(ana, ITEMS[:1])
    _mark(bia, ITEMS, OTHER_EVENT.id)

    assert [(view["student_name"], view["marked_count"]) for view in _listed()] == [("Ana", 1)]
    other = response_json(_list(event_id=OTHER_EVENT.id))
    assert [(view["student_name"], view["marked_count"]) for view in other] == [("Bia", 5)]


def test_rn020_list_exams_marked_count_ignores_marks_of_a_removed_exam(
    students: list[Student], copy_invocations: CopyInvocations
) -> None:
    """The marks of a removed exam wait for the cleanup under the old exam's id."""
    ana = students[0]
    removed = _attend(ana)
    _mark(ana, ITEMS)
    _remove(ana)
    assert len(answer_repo.list_answer_ids(removed["id"])) == 5  # cleanup not run yet
    attended = _attend(ana)
    _mark(ana, ITEMS[:1])

    listed = _listed()

    assert [(view["id"], view["marked_count"]) for view in listed] == [(attended["id"], 1)]
    # The pending removals' partition is never counted as an exam's answers.
    assert [removal.exam_id for removal in answer_repo.list_pending_removals()] == [removed["id"]]


def test_rn020_list_exams_marked_count_never_counts_the_removals_partition(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    _mark(ana, ITEMS[:2])
    _remove(ana)  # one pending removal in the reserved partition
    recorded = _record_calls(monkeypatch)

    assert answer_repo.count_answers(REMOVALS_PARTITION) == 0
    assert recorded == []


def test_rn020_list_exams_marked_count_in_a_closed_event(students: list[Student]) -> None:
    """An exam in progress in a closed event (data from before #198) is counted too."""
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    _mark(ana, ITEMS[:3])
    _decide(bia)
    table(EVENTS_TABLE_ENV).update_item(  # by hand: the route refuses it since #198
        Key={"id": EVENT.id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": "CLOSED"},
    )
    assert exam_repo.get_exam(EVENT.id, ana.id) is not None

    assert [view["marked_count"] for view in _listed()] == [3, None]


# --- unchanged without the parameter ------------------------------------------------------


def test_rn020_list_exams_marked_count_absent_without_the_parameter(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana, bia, caio = students
    for student in students:
        _attend(student)
    _mark(ana, ITEMS)
    _decide(caio)
    recorded = _record_calls(monkeypatch)

    listed = _listed(None)

    assert [view["student_name"] for view in listed] == ["Ana", "Bia", "Caio"]
    assert all(set(view) == EXAM_FIELDS for view in listed)
    # The same reads as before #211: the event by key, the exams eventually
    # consistent, the names; never Answers.
    assert [(operation, env) for operation, env, _ in recorded] == [
        ("GetItem", EVENTS_TABLE_ENV),
        ("Query", EXAMS_TABLE_ENV),
        ("BatchGetItem", STUDENTS_TABLE_ENV),
    ]
    exams_query = recorded[1][2]
    assert "ConsistentRead" not in exams_query
    assert "Select" not in exams_query


def test_rn020_list_exams_marked_count_absent_with_empty_query(students: list[Student]) -> None:
    """Other query parameters (and none at all) leave the list as before #211."""
    _attend(students[0])

    for query in (None, {}, {"active": "true"}):
        assert all(set(view) == EXAM_FIELDS for view in _listed(query))


# --- consistency and cost -----------------------------------------------------------------


def test_rn020_list_exams_marked_count_reads_consistently(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana, bia, caio = students
    exams = {student.id: _attend(student) for student in students}
    _mark(ana, ITEMS[:2])
    _decide(caio)
    recorded = _record_calls(monkeypatch)

    _listed()

    exams_queries = [params for operation, env, params in recorded if env == EXAMS_TABLE_ENV]
    assert exams_queries and all(query.get("ConsistentRead") is True for query in exams_queries)
    counts = _count_queries(recorded)
    # One COUNT per exam in progress (Ana and Bia), strongly consistent, on the table itself.
    assert len(counts) == 2
    for query in counts:
        assert query["Select"] == "COUNT"
        assert query["ConsistentRead"] is True
        assert "IndexName" not in query
        assert "Limit" not in query
    # Key("exam_id").eq(<id>): the boto3 condition, before it becomes an expression.
    counted = {query["KeyConditionExpression"].get_expression()["values"][1] for query in counts}
    assert counted == {exams[ana.id]["id"], exams[bia.id]["id"]}
    # Nothing else reads Answers, and nothing is written.
    assert {operation for operation, env, _ in recorded if env == ANSWERS_TABLE_ENV} == {"Query"}
    assert {operation for operation, _, _ in recorded} == {"GetItem", "Query", "BatchGetItem"}


def test_rn020_list_exams_marked_count_sees_a_mark_written_a_moment_ago(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """An eventually consistent COUNT could miss the last mark; the window never does."""
    ana = students[0]
    _attend(ana)
    _mark(ana, ITEMS[:2])
    original = BaseClient._make_api_call
    answers_table = os.environ[ANSWERS_TABLE_ENV]

    def lagging(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        response = original(self, operation_name, api_params)
        is_count = operation_name == "Query" and api_params.get("TableName") == answers_table
        if is_count and api_params.get("ConsistentRead") is not True:
            # A replica one mark behind.
            return {**response, "Count": max(0, response["Count"] - 1)}
        return response

    monkeypatch.setattr(BaseClient, "_make_api_call", lagging)

    assert [view["marked_count"] for view in _listed()] == [2]


def test_rn020_list_exams_marked_count_follows_count_pages(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """DynamoDB stops a COUNT page at 1 MB read; every page is summed."""
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    _mark(ana, ITEMS)
    _mark(bia, ITEMS[:3])
    original = BaseClient._make_api_call
    answers_table = os.environ[ANSWERS_TABLE_ENV]
    pages: list[dict[str, Any]] = []

    def small_pages(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "Query" and api_params.get("TableName") == answers_table:
            # Pages of 2 answers stand for pages of 1 MB.
            api_params = {**api_params, "Limit": 2}
            response = original(self, operation_name, api_params)
            pages.append({**api_params, "Count": response["Count"]})
            return response
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", small_pages)

    listed = _listed()

    assert [view["marked_count"] for view in listed] == [5, 3]
    # Ana: 2 + 2 + 1 in three pages; Bia: 2 + 1 in two.
    assert [page["Count"] for page in pages] == [2, 2, 1, 2, 1]
    assert all(page["ConsistentRead"] is True and page["Select"] == "COUNT" for page in pages)
    assert [("ExclusiveStartKey" in page) for page in pages] == [False, True, True, False, True]


def test_rn020_list_exams_marked_count_with_many_marks(students: list[Student]) -> None:
    """Straight in the repository: the count of an exam with more answers than one sheet."""
    ana = students[0]
    _attend(ana)
    exam = exam_repo.get_exam(EVENT.id, ana.id)
    assert isinstance(exam, Exam)
    for item in ITEMS:
        answer_repo.save_answer(exam, ExamAnswer(exam.id, item.id, True, EXAMINER.sub, NOW))

    assert answer_repo.count_answers(exam.id) == len(ITEMS)
    assert answer_repo.count_answers("exame-sem-marcacoes") == 0


# --- refusals -----------------------------------------------------------------------------


@pytest.mark.parametrize(
    "value",
    [
        "",
        "MARKED_COUNT",
        "marked_count,marked_count",  # repeated: the HTTP API joins the values with commas
        "marked_count,student_name",
        " marked_count",
        "marked_count ",
        "student_name",
        "true",
    ],
)
def test_rn020_list_exams_include_invalid_400(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    _attend(students[0])
    recorded = _record_calls(monkeypatch)

    response = _list({"include": value})

    assert response["statusCode"] == 400
    assert response_json(response) == {"message": MSG_INVALID_INCLUDE}
    # Refused before any read.
    assert recorded == []


def test_rn020_list_exams_include_invalid_comes_before_the_unknown_event(
    students: list[Student],
) -> None:
    """Checks in order: login (401), examiner (403), include (400), event (404)."""
    invalid = {"include": "tudo"}

    assert _list(invalid, user=None)["statusCode"] == 401
    forbidden = _list(invalid, user=GUARDIAN)
    assert forbidden["statusCode"] == 403
    assert response_json(forbidden) == {"message": "Esta área é dos examinadores"}
    refused = _list(invalid, event_id="nao-existe")
    assert refused["statusCode"] == 400
    assert response_json(refused) == {"message": MSG_INVALID_INCLUDE}
    missing = _list(INCLUDE, event_id="nao-existe")
    assert missing["statusCode"] == 404
    assert response_json(missing) == {"message": MSG_EVENT_NOT_FOUND}


@pytest.mark.parametrize("user", [None, GUARDIAN])
def test_rn020_list_exams_marked_count_only_examiners(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, user: User | None
) -> None:
    _attend(students[0])
    _mark(students[0], ITEMS[:1])
    recorded = _record_calls(monkeypatch)

    response = _list(INCLUDE, user=user)

    assert response["statusCode"] == (401 if user is None else 403)
    assert "marked_count" not in response["body"]
    assert recorded == []


@pytest.mark.parametrize("user", [EXAMINER, MASTER, SENSEI])
def test_rn020_list_exams_marked_count_any_examiner(students: list[Student], user: User) -> None:
    _attend(students[0])
    _mark(students[0], ITEMS[:2])

    response = _list(INCLUDE, user=user)

    assert response["statusCode"] == 200
    assert [view["marked_count"] for view in response_json(response)] == [2]


# --- capacity -----------------------------------------------------------------------------


def test_rn020_list_exams_marked_count_throttled_count_is_503(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    _mark(ana, ITEMS[:1])
    stub = throttle_dynamodb(monkeypatch, "Query", ANSWERS_TABLE_ENV)

    response = _list()

    assert_service_busy(response, stub)
    # Stopped at the first count: botocore already retried it.
    assert len(stub.calls) == 1


def test_rn020_list_exams_marked_count_throttled_on_a_later_page_is_503(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    _mark(ana, ITEMS)
    original = BaseClient._make_api_call
    answers_table = os.environ[ANSWERS_TABLE_ENV]

    def small_pages(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "Query" and api_params.get("TableName") == answers_table:
            api_params = {**api_params, "Limit": 2}
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", small_pages)
    stub = throttle_dynamodb(
        monkeypatch,
        "Query",
        ANSWERS_TABLE_ENV,
        code="ThrottlingException",
        matches=lambda params: "ExclusiveStartKey" in params,
    )

    assert_service_busy(_list(), stub)


@pytest.mark.parametrize(
    ("operation", "table_env"),
    [
        ("GetItem", EVENTS_TABLE_ENV),
        ("Query", EXAMS_TABLE_ENV),
        ("BatchGetItem", STUDENTS_TABLE_ENV),
    ],
)
def test_rn020_list_exams_marked_count_other_reads_throttled_are_503(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, operation: str, table_env: str
) -> None:
    _attend(students[0])
    _mark(students[0], ITEMS[:1])
    stub = throttle_dynamodb(monkeypatch, operation, table_env, code="RequestLimitExceeded")

    assert_service_busy(_list(), stub)


def test_rn020_list_exams_marked_count_unprocessed_names_are_503(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(students[0])
    stub = leave_batch_unprocessed(monkeypatch, STUDENTS_TABLE_ENV, times=None)

    assert_service_busy(_list(), stub)
