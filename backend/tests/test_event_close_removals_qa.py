"""QA of the closing that removes the attendances in progress (RN016, RN020; card #211).

Coverage the QA added on top of ``test_event_close_removals.py`` and
``test_event_close_removals_races.py``:

- **IAM, call by call.** Every AWS call the code really makes, recorded at
  the botocore level, in the success, the refusals and the re-reads, is
  checked against the policy of the function that runs it in
  ``infra/template.yaml`` (action, table and conditions:
  ``dynamodb:LeadingKeys`` of the pending removals, ``dynamodb:Select`` of
  the count): ``CloseEventWithRemovalsFunction``, ``ListEventExamsFunction``
  with ``include=marked_count`` and ``RemovedExamCleanupFunction`` started
  with ``exam_ids``. A missing grant would only show up in AWS, as
  AccessDenied.
- **Students left out of the transaction** (old data, nothing to change):
  the roles of the cancellation reasons stay aligned, so a failed delete
  still answers "lista mudou" and a failed student still plans again; 33
  old exams fit in 67 items.
- **Closing again after a reopening**, with new attendances: the counters
  keep adding up and each cleanup takes only its own exams.
- **The common closing at the same instant** (``PUT``) and **another closing
  between the refusal and the re-read**: 409 "O evento já está encerrado.",
  each attendance removed once and one cleanup.
- **``marked_count`` equals the sheet** (``summary`` THEORY + PRACTICE) with
  items of both kinds, marks replaced and unmarked.
"""

import os
from dataclasses import replace
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from botocore.client import BaseClient
from cfnlint.decode import decode
from conftest import (
    EXAMINER,
    GUARDIAN,
    CopyInvocations,
    api_event,
    belt_id,
    dynamodb_snapshot,
    make_student,
    response_json,
)

from domain import dates
from domain import requirement_profiles as profile_rules
from domain.event_closing import MAX_REMOVALS_ON_CLOSE
from domain.events import EventStatus, ExamEvent
from domain.requirements import Requirement, RequirementKind
from domain.settings import AcademySettings
from domain.students import MSG_GRADUATION_LOCKED, Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exam_removal_cleanup as cleanup
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import answers as answer_repo
from repository import events as event_repo
from repository import requirement_profiles as profile_repo
from repository import requirements as requirement_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import (
    ANSWERS_TABLE_ENV,
    BELTS_TABLE_ENV,
    EVENTS_TABLE_ENV,
    EXAMS_TABLE_ENV,
    REQUIREMENTS_TABLE_ENV,
    SETTINGS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    table,
)

NOW = "2026-12-02T12:00:00+00:00"
TODAY = date(2026, 12, 2)
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
EVENT = ExamEvent("event-a", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
TARGET = belt_id("Cinza/Azul")
THEORY = tuple(
    Requirement(
        f"t{index}", TARGET, RequirementKind.THEORY, "Vocabulário", f"Teoria {index}", None, index
    )
    for index in range(1, 4)
)
PRACTICE = tuple(
    Requirement(
        f"p{index}", TARGET, RequirementKind.PRACTICE, "Nage-waza", f"Prática {index}", None, index
    )
    for index in range(1, 3)
)
LIST_CHANGED = "A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar."
ALREADY_CLOSED = "O evento já está encerrado."
TEMPLATE = Path(__file__).resolve().parents[2] / "infra" / "template.yaml"


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)
    monkeypatch.setenv(cleanup.ITEMS_PER_SECOND_ENV, "1000")


@pytest.fixture
def invocations(copy_invocations: CopyInvocations) -> CopyInvocations:
    return copy_invocations


@pytest.fixture
def students(seeded: None, invocations: CopyInvocations) -> list[Student]:
    """``EVENT`` open, the sensei, items of both kinds of Cinza/Azul and Ana, Bia and Caio."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    event_repo.create_event(EVENT)
    for item in (*THEORY, *PRACTICE):
        requirement_repo.create_requirement(item)
    created = []
    for index, name in enumerate(("Ana", "Bia", "Caio"), start=1):
        student = replace(make_student(), id=f"student-{index}", full_name=name)
        student_repo.create_student(student)
        created.append(student)
    return created


# --- helpers ----------------------------------------------------------------------------


def _path(student: Student) -> dict[str, str]:
    return {"id": EVENT.id, "student_id": student.id}


def _attend(student: Student) -> dict[str, Any]:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _mark(student: Student, requirement_id: str, correct: bool = True) -> None:
    response = exam_handlers.mark_answer(
        api_event(
            EXAMINER,
            path={**_path(student), "requirement_id": requirement_id},
            body={"correct": correct},
        ),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def _unmark(student: Student, requirement_id: str) -> None:
    response = exam_handlers.unmark_answer(
        api_event(EXAMINER, path={**_path(student), "requirement_id": requirement_id}), None
    )
    assert response["statusCode"] == 200, response["body"]


def _decide(student: Student) -> None:
    response = exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student), body={"result": "FAILED"}), None
    )
    assert response["statusCode"] == 200, response["body"]


def _listed(*exams: dict[str, Any]) -> list[dict[str, str]]:
    return [{"student_id": exam["student_id"], "exam_id": exam["id"]} for exam in exams]


def _close(removals: list[dict[str, str]]) -> dict[str, Any]:
    return event_handlers.close_with_removals(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"remove_attendance_of": removals}), None
    )


def _put_event(status: str) -> dict[str, Any]:
    return event_handlers.update_event(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"name": EVENT.name, "status": status}),
        None,
    )


def _raw(env: str, key: dict[str, str]) -> dict[str, Any] | None:
    return table(env).get_item(Key=key, ConsistentRead=True).get("Item")


def _event_item() -> dict[str, Any]:
    item = _raw(EVENTS_TABLE_ENV, {"id": EVENT.id})
    assert item is not None
    return item


def _counters() -> tuple[int | None, int | None]:
    item = _event_item()

    def value(name: str) -> int | None:
        return int(item[name]) if name in item else None

    return value("exam_count"), value("exam_removals")


def _exam_item(student: Student) -> dict[str, Any] | None:
    return _raw(EXAMS_TABLE_ENV, {"event_id": EVENT.id, "student_id": student.id})


def _pending() -> list[str]:
    return [removal.exam_id for removal in answer_repo.list_pending_removals()]


def _legacy_exam(student: Student, exam_id: str) -> None:
    """An exam in progress written by hand: no marker on the student, never counted."""
    table(EXAMS_TABLE_ENV).put_item(
        Item={
            "id": exam_id,
            "event_id": EVENT.id,
            "student_id": student.id,
            "target_belt_id": TARGET,
            "kind": "BELT",
            "status": "IN_PROGRESS",
            "created_by": EXAMINER.sub,
            "created_at": NOW,
        }
    )


def _transactions(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "TransactWriteItems":
            calls.append(api_params)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return calls


def _closing_write(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "TransactWriteItems" and any(
        entry.get("Update", {}).get("TableName") == os.environ[EVENTS_TABLE_ENV]
        and ":closed" in entry["Update"].get("ExpressionAttributeValues", {})
        for entry in api_params.get("TransactItems", [])
    )


def _before(
    monkeypatch: pytest.MonkeyPatch,
    matches: Any,
    action: Any,
) -> list[bool]:
    """Run ``action`` once, right before the first call ``matches`` accepts (not inside it)."""
    original = BaseClient._make_api_call
    fired = [False]
    running = [False]

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not fired[0] and not running[0] and matches(operation_name, api_params):
            fired[0] = True
            running[0] = True
            try:
                action()
            finally:
                running[0] = False
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return fired


# --- IAM: every call the code makes is allowed by the function's policy --------------------

_TABLES = {
    BELTS_TABLE_ENV: "BeltsTable",
    STUDENTS_TABLE_ENV: "StudentsTable",
    EXAMS_TABLE_ENV: "ExamsTable",
    REQUIREMENTS_TABLE_ENV: "RequirementsTable",
    SETTINGS_TABLE_ENV: "SettingsTable",
    EVENTS_TABLE_ENV: "EventsTable",
    ANSWERS_TABLE_ENV: "AnswersTable",
}
# Partition key of each table (dynamodb:LeadingKeys of a write).
_PARTITION = {
    "StudentsTable": "id",
    "ExamsTable": "event_id",
    "EventsTable": "id",
    "AnswersTable": "exam_id",
    "RequirementsTable": "id",
    "SettingsTable": "id",
    "BeltsTable": "id",
}
# Function names the code invokes (from the environment, as SAM sets them).
_FUNCTIONS = {"EXAM_REMOVAL_CLEANUP_FUNCTION": "RemovedExamCleanupFunction"}
_TRANSACTION_ACTIONS = {
    "Put": "PutItem",
    "Update": "UpdateItem",
    "Delete": "DeleteItem",
    "ConditionCheck": "ConditionCheckItem",
}


@pytest.fixture(scope="module")
def template() -> dict[str, Any]:
    parsed, errors = decode(str(TEMPLATE))
    assert not errors, errors
    return parsed


def _logical_table(name: str) -> str:
    by_name = {os.environ[env]: logical for env, logical in _TABLES.items()}
    return by_name[name]


def _plain(value: Any) -> Any:
    """A key value as sent: high level (``str``) or already serialized (``{"S": ...}``)."""
    if isinstance(value, dict) and len(value) == 1 and next(iter(value)) in {"S", "N", "B"}:
        return next(iter(value.values()))
    return value


class _Grant:
    """One permission a call needs: action, resource (logical id) and condition keys."""

    def __init__(
        self, action: str, resource: str, keys: dict[str, list[str]], index: str | None = None
    ) -> None:
        self.action = action
        self.resource = resource
        self.keys = keys
        self.index = index

    def __repr__(self) -> str:
        where = f"{self.resource}/index/{self.index}" if self.index else self.resource
        return f"{self.action} on {where} with {self.keys}"


def _grants(service: str, operation: str, params: dict[str, Any]) -> list[_Grant]:
    """The IAM permissions one botocore call needs (Service Authorization Reference)."""
    if service == "lambda":
        functions = {os.environ[env]: name for env, name in _FUNCTIONS.items()}
        return [_Grant(f"lambda:{operation}Function", functions[params["FunctionName"]], {})]
    assert service == "dynamodb", service
    if operation == "TransactWriteItems":
        grants = []
        for entry in params["TransactItems"]:
            (kind, body), *_ = entry.items()
            logical = _logical_table(body["TableName"])
            key = body["Item"] if kind == "Put" else body["Key"]
            leading = [_plain(key[_PARTITION[logical]])]
            grants.append(
                _Grant(
                    f"dynamodb:{_TRANSACTION_ACTIONS[kind]}",
                    logical,
                    {"dynamodb:LeadingKeys": leading},
                )
            )
        return grants
    if operation == "BatchGetItem":
        return [
            _Grant("dynamodb:BatchGetItem", _logical_table(name), {})
            for name in params["RequestItems"]
        ]
    logical = _logical_table(params["TableName"])
    keys: dict[str, list[str]] = {}
    if operation == "Query" and "Select" in params:
        keys["dynamodb:Select"] = [params["Select"]]
    if operation in {"GetItem", "PutItem", "UpdateItem", "DeleteItem"}:
        key = params["Item"] if operation == "PutItem" else params["Key"]
        keys["dynamodb:LeadingKeys"] = [_plain(key[_PARTITION[logical]])]
    return [_Grant(f"dynamodb:{operation}", logical, keys, params.get("IndexName"))]


def _as_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else [value]


def _condition_holds(condition: dict[str, Any], keys: dict[str, list[str]]) -> bool:
    """``StringEquals`` and ``ForAllValues:StringEquals``, as IAM evaluates them."""
    for operator, tests in condition.items():
        for key, expected in tests.items():
            allowed = {str(value) for value in _as_list(expected)}
            sent = keys.get(key)
            if operator == "StringEquals":
                # A missing key never matches.
                if not sent or any(value not in allowed for value in sent):
                    return False
            elif operator == "ForAllValues:StringEquals":
                # A missing key matches (empty set).
                if sent and any(value not in allowed for value in sent):
                    return False
            else:
                raise AssertionError(f"Operator not handled by this test: {operator}")
    return True


def _allowed(statements: list[dict[str, Any]], grant: _Grant) -> bool:
    for statement in statements:
        if statement.get("Effect") != "Allow":
            continue
        actions = {action.lower() for action in _as_list(statement["Action"])}
        if grant.action.lower() not in actions:
            continue
        resources = _as_list(statement["Resource"])
        if grant.index is not None:
            continue  # no statement of these functions grants an index
        if {"Fn::GetAtt": [grant.resource, "Arn"]} not in resources:
            continue
        if _condition_holds(statement.get("Condition", {}), grant.keys):
            return True
    return False


def _statements(template: dict[str, Any], function: str) -> list[dict[str, Any]]:
    policies = template["Resources"][function]["Properties"]["Policies"]
    return [statement for policy in policies for statement in policy["Statement"]]


class _Calls:
    """Every AWS call made while ``recording``, at the botocore level (before moto)."""

    def __init__(self) -> None:
        self.recording = True
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    def grants(self) -> list[_Grant]:
        return [grant for call in self.calls for grant in _grants(*call)]


def _record_calls(monkeypatch: pytest.MonkeyPatch) -> _Calls:
    calls = _Calls()
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if calls.recording:
            service = self.meta.service_model.service_name
            # A copy: the resource layer serializes the parameters in place.
            calls.calls.append((service, operation_name, _copy(api_params)))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return calls


def _copy(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _copy(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_copy(item) for item in value]
    return value


def _assert_every_call_allowed(
    template: dict[str, Any], function: str, calls: _Calls
) -> set[tuple[str, str]]:
    statements = _statements(template, function)
    denied = [grant for grant in calls.grants() if not _allowed(statements, grant)]
    assert denied == [], f"{function} would get AccessDenied for: {denied}"
    return {(grant.action, grant.resource) for grant in calls.grants()}


def _paused(calls: _Calls, action: Any) -> Any:
    """``action`` run by another function: its calls are not this function's."""

    def run() -> None:
        calls.recording = False
        try:
            action()
        finally:
            calls.recording = True

    return run


def test_rn016_close_iam_check_catches_a_call_outside_the_policy(
    template: dict[str, Any],
) -> None:
    """The check above is not vacuous: what the policies leave out is refused."""
    close = _statements(template, "CloseEventWithRemovalsFunction")
    listing = _statements(template, "ListEventExamsFunction")
    removals = {"dynamodb:LeadingKeys": ["#exam-removals"]}

    assert _allowed(close, _Grant("dynamodb:PutItem", "AnswersTable", removals))
    # An answer of an exam, a delete in Answers, a read of Requirements, an index.
    assert not _allowed(
        close, _Grant("dynamodb:PutItem", "AnswersTable", {"dynamodb:LeadingKeys": ["exam-1"]})
    )
    assert not _allowed(close, _Grant("dynamodb:DeleteItem", "AnswersTable", removals))
    assert not _allowed(close, _Grant("dynamodb:GetItem", "RequirementsTable", {}))
    assert not _allowed(close, _Grant("dynamodb:Query", "ExamsTable", {}, index="by_student"))
    # The count only: a Query of Answers without Select, or reading the items, is refused.
    count = {"dynamodb:Select": ["COUNT"]}
    assert _allowed(listing, _Grant("dynamodb:Query", "AnswersTable", count))
    assert not _allowed(listing, _Grant("dynamodb:Query", "AnswersTable", {}))
    assert not _allowed(
        listing, _Grant("dynamodb:Query", "AnswersTable", {"dynamodb:Select": ["ALL_ATTRIBUTES"]})
    )


def test_rn016_close_iam_covers_every_call_of_a_closing(
    students: list[Student],
    invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    template: dict[str, Any],
) -> None:
    """Success with marks, and the student re-read after its condition failed."""
    ana, bia, caio = students
    exams = [_attend(ana), _attend(bia)]
    _mark(ana, THEORY[0].id)
    _attend(caio)
    _decide(caio)
    calls = _record_calls(monkeypatch)
    original = BaseClient._make_api_call
    changed = [False]

    def touch_student(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        # The first closing transaction finds Ana changed after the read: plan again.
        if not changed[0] and _closing_write(operation_name, api_params):
            changed[0] = True
            calls.recording = False
            table(STUDENTS_TABLE_ENV).update_item(
                Key={"id": ana.id},
                UpdateExpression="SET exam_count = :zero",
                ExpressionAttributeValues={":zero": 0},
            )
            calls.recording = True
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", touch_student)

    response = _close(_listed(*exams))

    assert response["statusCode"] == 200, response["body"]
    assert changed[0]
    used = _assert_every_call_allowed(template, "CloseEventWithRemovalsFunction", calls)
    assert {
        ("dynamodb:GetItem", "EventsTable"),
        ("dynamodb:Query", "ExamsTable"),
        ("dynamodb:BatchGetItem", "StudentsTable"),
        ("dynamodb:UpdateItem", "EventsTable"),
        ("dynamodb:DeleteItem", "ExamsTable"),
        ("dynamodb:PutItem", "AnswersTable"),
        ("dynamodb:UpdateItem", "StudentsTable"),
        ("lambda:InvokeFunction", "RemovedExamCleanupFunction"),
    } == used
    assert len(invocations.calls) == 1


@pytest.mark.parametrize("race", ["attendance", "deleted", "decided", "closed"])
def test_rn016_close_iam_covers_every_call_of_a_refusal(
    students: list[Student],
    invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    template: dict[str, Any],
    race: str,
) -> None:
    """The re-reads after a refused transaction (event, then the check once more)."""
    ana, bia, _ = students
    exams = [] if race == "deleted" else [_attend(ana)]
    calls = _record_calls(monkeypatch)

    def concurrent() -> None:
        if race == "attendance":
            _attend(bia)
        elif race == "deleted":
            table(EVENTS_TABLE_ENV).delete_item(Key={"id": EVENT.id})
        elif race == "decided":
            _decide(ana)
        else:
            # Another closing removed Ana and closed the event.
            assert _close(_listed(*exams))["statusCode"] == 200

    fired = _before(monkeypatch, _closing_write, _paused(calls, concurrent))

    response = _close(_listed(*exams))

    assert fired[0]
    expected = {
        "attendance": (409, LIST_CHANGED),
        "deleted": (404, "Evento não encontrado"),
        "decided": (409, LIST_CHANGED),
        "closed": (409, ALREADY_CLOSED),
    }[race]
    assert (response["statusCode"], response_json(response)["message"]) == expected
    _assert_every_call_allowed(template, "CloseEventWithRemovalsFunction", calls)


def test_rn020_list_exams_marked_count_iam_covers_every_call(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, template: dict[str, Any]
) -> None:
    ana, bia, caio = students
    _attend(ana)
    _mark(ana, THEORY[0].id)
    _attend(bia)
    _attend(caio)
    _decide(caio)
    calls = _record_calls(monkeypatch)

    response = exam_handlers.list_event_exams(
        api_event(EXAMINER, path={"id": EVENT.id}, query={"include": "marked_count"}), None
    )

    assert response["statusCode"] == 200, response["body"]
    used = _assert_every_call_allowed(template, "ListEventExamsFunction", calls)
    assert ("dynamodb:Query", "AnswersTable") in used
    # Two exams in progress: two counts, each only with Select COUNT.
    counts = [
        params
        for _, operation, params in calls.calls
        if operation == "Query" and params["TableName"] == os.environ[ANSWERS_TABLE_ENV]
    ]
    assert len(counts) == 2
    assert all(params["Select"] == "COUNT" for params in counts)


def test_rn020_cleanup_with_exam_ids_iam_covers_every_call(
    students: list[Student],
    invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    template: dict[str, Any],
) -> None:
    ana, bia, _ = students
    exams = [_attend(ana), _attend(bia)]
    _mark(ana, THEORY[0].id)
    _mark(bia, PRACTICE[0].id)
    assert _close(_listed(*exams))["statusCode"] == 200
    calls = _record_calls(monkeypatch)

    outcome = cleanup.handler(invocations.calls[0]["Payload"], None)

    assert outcome["outcome"] == "DONE", outcome
    _assert_every_call_allowed(template, "RemovedExamCleanupFunction", calls)
    assert _pending() == []


# --- students left out of the transaction (old data) ---------------------------------------


def test_rn016_close_failed_delete_after_a_student_left_out_is_list_changed(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Ana (old exam) has no student item in the transaction; Bia is decided before the write."""
    ana, bia, caio = students
    _legacy_exam(ana, "exam-legacy-ana")
    bia_exam = _attend(bia)
    caio_exam = _attend(caio)
    removals = [
        {"student_id": ana.id, "exam_id": "exam-legacy-ana"},
        *_listed(bia_exam, caio_exam),
    ]
    snapshot: list[dict[str, list[str]]] = []

    def decide_bia() -> None:
        _decide(bia)
        snapshot.append(dynamodb_snapshot())

    fired = _before(monkeypatch, _closing_write, decide_bia)

    response = _close(removals)

    assert fired[0]
    assert response["statusCode"] == 409
    assert response_json(response) == {"message": LIST_CHANGED}
    assert dynamodb_snapshot() == snapshot[0]
    assert _event_item()["status"] == "OPEN"
    assert _exam_item(ana) is not None and _exam_item(caio) is not None
    assert invocations.calls == []


def test_rn020_close_failed_student_after_a_student_left_out_plans_again(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Ana (old exam) is left out; Caio's update fails once and is planned again."""
    ana, bia, caio = students
    _legacy_exam(ana, "exam-legacy-ana")
    bia_exam = _attend(bia)
    caio_exam = _attend(caio)
    calls = _transactions(monkeypatch)
    original = BaseClient._make_api_call
    changed = [False]

    def touch_caio(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not changed[0] and _closing_write(operation_name, api_params):
            changed[0] = True
            table(STUDENTS_TABLE_ENV).update_item(
                Key={"id": caio.id},
                UpdateExpression="SET exam_count = :zero",
                ExpressionAttributeValues={":zero": 0},
            )
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", touch_caio)

    response = _close(
        [{"student_id": ana.id, "exam_id": "exam-legacy-ana"}, *_listed(bia_exam, caio_exam)]
    )

    assert response["statusCode"] == 200, response["body"]
    closing = [call for call in calls if _closing_write("TransactWriteItems", call)]
    # 1 event + Ana (2: no student) + Bia (3) + Caio (3), then Caio's counter is
    # already 0 but his marker is still this exam's: the item stays.
    assert [len(call["TransactItems"]) for call in closing] == [9, 9]
    assert _counters() == (0, 3)
    caio_item = _raw(STUDENTS_TABLE_ENV, {"id": caio.id})
    assert caio_item is not None
    assert "exam_in_progress_id" not in caio_item
    assert int(caio_item["exam_count"]) == 0
    assert sorted(_pending()) == sorted(["exam-legacy-ana", bia_exam["id"], caio_exam["id"]])


def test_rn016_close_33_old_exams_without_student_items(
    seeded: None, invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """33 exams written by hand: 1 + 2 x 33 = 67 items, every counter never below zero."""
    event_repo.create_event(EVENT)
    removals = []
    for index in range(MAX_REMOVALS_ON_CLOSE):
        student = replace(make_student(), id=f"student-{index:02d}", full_name=f"Aluno {index:02d}")
        student_repo.create_student(student)
        _legacy_exam(student, f"exam-legacy-{index:02d}")
        removals.append({"student_id": student.id, "exam_id": f"exam-legacy-{index:02d}"})
    calls = _transactions(monkeypatch)

    response = _close(removals)

    assert response["statusCode"] == 200, response["body"]
    assert response_json(response)["removed_count"] == 33
    assert [len(call["TransactItems"]) for call in calls] == [67]
    assert _counters() == (0, 33)
    assert len(_pending()) == 33


# --- closing again after a reopening --------------------------------------------------------


def test_rn016_close_reopen_attend_and_close_again(
    students: list[Student], invocations: CopyInvocations
) -> None:
    ana, bia, caio = students
    first = [_attend(ana), _attend(bia)]
    _mark(ana, THEORY[0].id)
    assert _close(_listed(*first))["statusCode"] == 200
    assert _counters() == (0, 2)

    assert _put_event("OPEN")["statusCode"] == 200
    # The stale list of the first window no longer matches anything.
    stale = _close(_listed(*first))
    assert stale["statusCode"] == 409
    assert response_json(stale) == {"message": LIST_CHANGED}
    second = [_attend(ana), _attend(caio)]
    _mark(ana, THEORY[1].id)
    _decide(caio)
    assert _counters() == (2, 2)

    response = _close(_listed(second[0]))

    assert response["statusCode"] == 200, response["body"]
    assert response_json(response)["removed_count"] == 1
    assert _counters() == (1, 3)
    assert _exam_item(caio)["status"] == "FAILED"
    assert [call["Payload"] for call in invocations.calls] == [
        {"exam_ids": [exam["id"] for exam in first]},
        {"exam_ids": [second[0]["id"]]},
    ]
    for call in invocations.calls:
        assert cleanup.handler(call["Payload"], None)["outcome"] == "DONE"
    assert _pending() == []
    # Every mark of the removed exams was discounted once.
    for item in (THEORY[0], THEORY[1]):
        stored = _raw(REQUIREMENTS_TABLE_ENV, {"id": item.id})
        assert stored is not None
        assert int(stored.get("answer_count", 0)) == 0
    # Reopened and closed by the common PUT: nothing in progress, accepted.
    assert _put_event("OPEN")["statusCode"] == 200
    assert _put_event("CLOSED")["statusCode"] == 200


# --- another closing at the same instant ----------------------------------------------------


def test_rn016_close_common_closing_at_the_same_instant_is_already_closed(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No exam in progress: the PUT closes first; the POST answers 409, nothing else written."""
    ana = students[0]
    _attend(ana)
    _decide(ana)
    after_put: list[dict[str, list[str]]] = []

    def common_closing() -> None:
        assert _put_event("CLOSED")["statusCode"] == 200
        after_put.append(dynamodb_snapshot())

    fired = _before(monkeypatch, _closing_write, common_closing)

    response = _close([])

    assert fired[0]
    assert response["statusCode"] == 409
    assert response_json(response) == {"message": ALREADY_CLOSED}
    assert dynamodb_snapshot() == after_put[0]
    assert invocations.calls == []


def test_rn016_close_closed_by_another_before_the_reread_is_already_closed(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An attendance and its removal move the counters; then another closing lands first."""
    ana, bia, _ = students
    exam = _attend(ana)
    bia_exams: list[str] = []

    def attend_and_remove_bia() -> None:
        bia_exams.append(_attend(bia)["id"])
        removed = exam_handlers.remove_attendance(api_event(EXAMINER, path=_path(bia)), None)
        assert removed["statusCode"] == 204, removed["body"]

    original = BaseClient._make_api_call
    state = {"transactions": 0, "other_closed": False, "running": False}

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not state["running"]:
            if _closing_write(operation_name, api_params) and state["transactions"] == 0:
                state["transactions"] = 1
                state["running"] = True
                try:
                    attend_and_remove_bia()
                finally:
                    state["running"] = False
            elif (
                operation_name == "GetItem"
                and api_params.get("TableName") == os.environ[EVENTS_TABLE_ENV]
                and state["transactions"] == 1
                and not state["other_closed"]
            ):
                # The re-read after the refusal: another examiner closed it just before.
                state["other_closed"] = True
                state["running"] = True
                try:
                    assert _close(_listed(exam))["statusCode"] == 200
                finally:
                    state["running"] = False
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)

    response = _close(_listed(exam))

    assert state["other_closed"]
    assert response["statusCode"] == 409
    assert response_json(response) == {"message": ALREADY_CLOSED}
    assert _event_item()["status"] == "CLOSED"
    # Ana removed once (by the other closing), Bia once (by hand): 2 attendances, 2 removals.
    assert _counters() == (0, 2)
    assert sorted(_pending()) == sorted([exam["id"], *bia_exams])
    # One cleanup for Bia's removal, one for the other closing; none for the refused one.
    assert [call["Payload"] for call in invocations.calls] == [
        {"exam_id": bia_exams[0]},
        {"exam_ids": [exam["id"]]},
    ]


# --- marked_count equals the sheet ----------------------------------------------------------


def _sheet_marked(student: Student) -> int:
    sheet = response_json(
        exam_handlers.get_exam_sheet(api_event(EXAMINER, path=_path(student)), None)
    )
    return sheet["summary"]["THEORY"]["marked"] + sheet["summary"]["PRACTICE"]["marked"]


def _marked_counts() -> dict[str, int | None]:
    response = exam_handlers.list_event_exams(
        api_event(EXAMINER, path={"id": EVENT.id}, query={"include": "marked_count"}), None
    )
    assert response["statusCode"] == 200, response["body"]
    return {view["student_id"]: view["marked_count"] for view in response_json(response)}


def test_rn020_marked_count_equals_the_sheet_with_both_kinds(students: list[Student]) -> None:
    ana, bia, caio = students
    for student in students:
        _attend(student)
    _mark(ana, THEORY[0].id)
    _mark(ana, THEORY[0].id, correct=False)  # replaced, still one mark
    _mark(ana, PRACTICE[0].id, correct=False)
    _mark(ana, PRACTICE[1].id)
    _mark(bia, THEORY[1].id)
    _mark(bia, PRACTICE[0].id)
    _unmark(bia, THEORY[1].id)
    _mark(caio, THEORY[2].id)

    counts = _marked_counts()

    assert counts == {ana.id: 3, bia.id: 1, caio.id: 1}
    for student in students:
        assert counts[student.id] == _sheet_marked(student), student.full_name
    _decide(caio)
    assert _marked_counts()[caio.id] is None


# --- change of profile at the same instant, and an old marker -------------------------------


def test_rn016_close_profile_changed_before_the_write_stays_changed_and_closed(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No exam: a change of profile lands before the closing's write; both are kept."""
    profile_id = "profile-qa"
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id=profile_id,
            name="Perfil QA",
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready(profile_id, NOW, 0, 0)

    def change_profile() -> None:
        changed = event_handlers.update_event(
            api_event(
                EXAMINER,
                path={"id": EVENT.id},
                body={"name": EVENT.name, "status": "OPEN", "profile_id": profile_id},
            ),
            None,
        )
        assert changed["statusCode"] == 200, changed["body"]

    fired = _before(monkeypatch, _closing_write, change_profile)

    response = _close([])

    assert fired[0]
    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["status"], stored["profile_id"]) == ("CLOSED", profile_id)
    assert invocations.calls == []


def test_rn020_close_old_marker_without_its_event_is_removed(
    students: list[Student], invocations: CopyInvocations
) -> None:
    """A marker from before #198 (no ``exam_in_progress_event_id``) leaves with the exam."""
    ana = students[0]
    exam = _attend(ana)
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": ana.id}, UpdateExpression="REMOVE exam_in_progress_event_id"
    )
    # An event from before the counters (#144): neither counter stored.
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id}, UpdateExpression="REMOVE exam_count, exam_removals"
    )

    response = _close(_listed(exam))

    assert response["statusCode"] == 200, response["body"]
    stored = _raw(STUDENTS_TABLE_ENV, {"id": ana.id})
    assert stored is not None
    assert "exam_in_progress_id" not in stored
    assert "exam_in_progress_event_id" not in stored
    assert int(stored["exam_count"]) == 0
    assert _counters() == (0, 1)
    assert _pending() == [exam["id"]]


def test_rn013_guardian_lock_lifts_after_the_closing_removes_the_only_exam(
    students: list[Student], invocations: CopyInvocations
) -> None:
    """Ana's only exam is removed by the closing; Caio keeps his decided exam and the lock."""
    ana, _, caio = students
    exam = _attend(ana)
    _attend(caio)
    _decide(caio)

    def edit(student: Student) -> dict[str, Any]:
        body = {
            "full_name": student.full_name,
            "birth_date": student.birth_date.isoformat(),
            "current_belt_id": student.current_belt_id,
            "current_belt_since": student.current_belt_since.isoformat(),
            "stripes": 1,
            "active": True,
        }
        return student_handlers.update_student(
            api_event(GUARDIAN, path={"id": student.id}, body=body), None
        )

    locked = edit(ana)
    assert _close(_listed(exam))["statusCode"] == 200
    edited = edit(ana)
    still_locked = edit(caio)

    assert locked["statusCode"] == 403
    assert response_json(locked) == {"message": MSG_GRADUATION_LOCKED}
    assert edited["statusCode"] == 200, edited["body"]
    assert still_locked["statusCode"] == 403
    assert response_json(still_locked) == {"message": MSG_GRADUATION_LOCKED}
