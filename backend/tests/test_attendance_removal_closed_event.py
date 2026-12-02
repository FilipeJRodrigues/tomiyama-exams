"""Removal of an attendance in a closed event (RN020, decision of 2026-12-02, #210).

Until #210 the removal answered 400 "Evento encerrado" in a closed event, and
an exam left in progress there (data from before #198) was cleared by
reopening the event, removing and closing it again. Now the removal is allowed
in an open or a closed event, with the same rules (any examiner, only an exam
in progress, the same effects and counters). What is checked here:

- the removal itself in a closed event: 204, with and without marks, every
  effect (exam, pending removal and cleanup, marker, both counters);
- the refusals that stay (401, 403, 404, 409 of a decided exam) and the
  ones that only the removal escapes: in a closed event the attendance and
  the marking are still 400 "Evento encerrado" (RN016);
- RN008a: an exam in progress in a closed event is decided by the sensei or
  has its attendance removed;
- the event's guards after a removal in a closed event: reopening, closing
  again (counting only the exams left), renaming the closed event, deleting
  it once its last exam is removed, and the student free for another event;
- the races of the removal with reopening, renaming and closing the same
  event, and with the decision: never 500, never a wrong counter.
"""

import os
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from botocore.exceptions import ClientError
from conftest import (
    EXAMINER,
    GUARDIAN,
    MASTER,
    CopyInvocations,
    api_event,
    belt_id,
    dynamodb_snapshot,
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import dates
from domain.events import MSG_EVENT_HAS_EXAMS, MSG_EVENT_TRY_AGAIN, EventStatus, ExamEvent
from domain.exams import MSG_EVENT_CLOSED, MSG_EXAM_DECIDED, MSG_EXAM_NOT_FOUND
from domain.requirements import Requirement, RequirementKind
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exam_removal_cleanup as cleanup
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import answers as answer_repo
from repository import events as event_repo
from repository import requirements as requirement_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import (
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
OTHER_EVENT = ExamEvent(
    "event-b", "Exame setembro/2027", date(2027, 9, 25), EventStatus.OPEN, NOW, NOW
)
NEW_NAME = "Exame março/2027 (fim)"
TARGET = belt_id("Cinza/Azul")
ITEMS = tuple(
    Requirement(
        f"t{index}", TARGET, RequirementKind.THEORY, "Vocabulário", f"Item {index}", None, index
    )
    for index in range(1, 4)
)
CLEANUP_FUNCTION = "test-exam-removal-cleanup"
ONE_IN_PROGRESS = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)
HELD_BY_THE_CLOSED_EVENT = (
    "O aluno já tem um exame em andamento no evento Exame março/2027 (20/03/2027)."
    " Decida esse exame ou remova a presença primeiro."
)
HELD = "TransactionConflictException"


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)
    monkeypatch.setenv(cleanup.ITEMS_PER_SECOND_ENV, "1000")


@pytest.fixture
def no_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    """The retries of the event's writes and of the removal do not wait."""
    monkeypatch.setattr("repository.events.time.sleep", lambda _: None)
    monkeypatch.setattr("repository.exams.time.sleep", lambda _: None)


@pytest.fixture
def students(seeded: None, copy_invocations: CopyInvocations) -> list[Student]:
    """Two open events, the sensei set, the items of Cinza/Azul and Ana, Bia and Caio (Cinza)."""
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
    for index, name in enumerate(("Ana", "Bia", "Caio"), start=1):
        student = replace(make_student(), id=f"student-{index}", full_name=name)
        student_repo.create_student(student)
        created.append(student)
    return created


# --- helpers ------------------------------------------------------------------------------


def _path(student: Student, event_id: str = EVENT.id) -> dict[str, str]:
    return {"id": event_id, "student_id": student.id}


def _attend_route(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    return exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )


def _attend(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    response = _attend_route(student, event_id)
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _remove(
    student: Student, event_id: str = EVENT.id, user: User | None = EXAMINER
) -> dict[str, Any]:
    return exam_handlers.remove_attendance(api_event(user, path=_path(student, event_id)), None)


def _mark_route(student: Student, requirement_id: str) -> dict[str, Any]:
    return exam_handlers.mark_answer(
        api_event(
            EXAMINER,
            path={**_path(student), "requirement_id": requirement_id},
            body={"correct": True},
        ),
        None,
    )


def _unmark_route(student: Student, requirement_id: str) -> dict[str, Any]:
    return exam_handlers.unmark_answer(
        api_event(EXAMINER, path={**_path(student), "requirement_id": requirement_id}), None
    )


def _mark(student: Student, requirement_id: str) -> None:
    response = _mark_route(student, requirement_id)
    assert response["statusCode"] == 200, response["body"]


def _decide(student: Student, result: str = "FAILED") -> dict[str, Any]:
    return exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student), body={"result": result}), None
    )


def _put(body: dict[str, Any]) -> dict[str, Any]:
    return event_handlers.update_event(api_event(EXAMINER, path={"id": EVENT.id}, body=body), None)


def _reopen() -> dict[str, Any]:
    return _put({"name": EVENT.name, "status": "OPEN"})


def _close() -> dict[str, Any]:
    return _put({"name": EVENT.name, "status": "CLOSED"})


def _rename_closed() -> dict[str, Any]:
    return _put({"name": NEW_NAME, "status": "CLOSED"})


def _close_by_hand() -> None:
    """Close ``EVENT`` with exams in progress, as before #198 (the route refuses it since)."""
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": "CLOSED"},
    )


def _raw(env: str, key: dict[str, str]) -> dict[str, Any] | None:
    return table(env).get_item(Key=key, ConsistentRead=True).get("Item")


def _event_item() -> dict[str, Any]:
    item = _raw(EVENTS_TABLE_ENV, {"id": EVENT.id})
    assert item is not None
    return item


def _counters() -> tuple[int | None, int | None]:
    """``exam_count`` and ``exam_removals`` of ``EVENT`` (None when absent)."""
    item = _event_item()

    def counter(name: str) -> int | None:
        return int(item[name]) if name in item else None

    return counter("exam_count"), counter("exam_removals")


def _student_item(student: Student) -> dict[str, Any]:
    item = _raw(STUDENTS_TABLE_ENV, {"id": student.id})
    assert item is not None
    return item


def _exam_item(student: Student, event_id: str = EVENT.id) -> dict[str, Any] | None:
    return _raw(EXAMS_TABLE_ENV, {"event_id": event_id, "student_id": student.id})


def _answer_counts() -> list[int]:
    counts = []
    for item in ITEMS:
        stored = _raw(REQUIREMENTS_TABLE_ENV, {"id": item.id})
        assert stored is not None
        counts.append(int(stored.get("answer_count", 0)))
    return counts


def _pending() -> list[str]:
    return sorted(removal.exam_id for removal in answer_repo.list_pending_removals())


def _in_progress_of(student: Student) -> dict[str, Any] | None:
    listed = response_json(student_handlers.list_students(api_event(EXAMINER), None))
    return {view["id"]: view["exam_in_progress"] for view in listed}[student.id]


@dataclass
class _Step:
    """Run ``action`` once, right before the first call ``matches`` accepts reaches DynamoDB."""

    matches: Callable[[str, dict[str, Any]], bool]
    action: Callable[[], None]
    fired: bool = False


def _inject(monkeypatch: pytest.MonkeyPatch, *steps: _Step) -> None:
    """Install ``steps``; the calls of an action run unchecked (no step fires inside another)."""
    original = BaseClient._make_api_call
    running = [False]

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not running[0]:
            for step in steps:
                if not step.fired and step.matches(operation_name, api_params):
                    step.fired = True
                    running[0] = True
                    try:
                        step.action()
                    finally:
                        running[0] = False
                    break
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)


def _writes(api_params: dict[str, Any], kind: str, env: str) -> bool:
    name = os.environ[env]
    return any(
        kind in entry and entry[kind]["TableName"] == name
        for entry in api_params.get("TransactItems", [])
    )


def _removal_transaction(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "TransactWriteItems" and _writes(api_params, "Delete", EXAMS_TABLE_ENV)


def _decision_transaction(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "TransactWriteItems" and _writes(
        api_params, "ConditionCheck", SETTINGS_TABLE_ENV
    )


def _closing_count(operation: str, api_params: dict[str, Any]) -> bool:
    return (
        operation == "Query"
        and api_params.get("TableName") == os.environ[EXAMS_TABLE_ENV]
        and api_params.get("ConsistentRead") is True
        and "IndexName" not in api_params
    )


def _event_write(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "UpdateItem" and api_params.get("TableName") == os.environ[EVENTS_TABLE_ENV]


Step = tuple[str | None, Callable[[], None] | None]


def _script_event_updates(monkeypatch: pytest.MonkeyPatch, script: list[Step]) -> list[str]:
    """Answer the request's ``UpdateItem`` calls on ``Events`` following ``script``.

    Each step is ``(code, action)``: ``action`` runs first (another request,
    whose own calls go to moto unchanged), then the call fails with ``code``
    (``TransactionConflictException``: the other request's transaction holds
    the item) or, when it is None, goes to moto. After the script, moto answers.

    Returns:
        The code each of the request's ``UpdateItem`` calls on ``Events`` got
        (``"moto"`` when it went through).
    """
    events_table = os.environ[EVENTS_TABLE_ENV]
    original = BaseClient._make_api_call
    answered: list[str] = []
    nested = [False]

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not nested[0]
            and operation_name == "UpdateItem"
            and events_table in dynamodb_tables_of(api_params)
        ):
            step = len(answered)
            code, action = script[step] if step < len(script) else (None, None)
            answered.append(code or "moto")
            if action is not None:
                nested[0] = True
                try:
                    action()
                finally:
                    nested[0] = False
            if code is not None:
                raise ClientError({"Error": {"Code": code, "Message": "x"}}, operation_name)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return answered


# --- the removal in a closed event ------------------------------------------------------------


@pytest.mark.parametrize("marks", [0, 3], ids=["sem-marcacoes", "com-marcacoes"])
def test_rn020_closed_event_removal_is_204_and_clears_everything(
    students: list[Student], copy_invocations: CopyInvocations, marks: int
) -> None:
    ana, bia, _ = students
    exam = _attend(ana)
    bia_exam = _attend(bia)
    for item in ITEMS[:marks]:
        _mark(ana, item.id)
    _mark(bia, ITEMS[0].id)
    _close_by_hand()
    assert _counters() == (2, None)

    response = _remove(ana)

    assert response == {"statusCode": 204}
    assert _exam_item(ana) is None
    stored = _event_item()
    assert (stored["status"], stored["name"]) == ("CLOSED", EVENT.name)
    assert _counters() == (1, 1)
    ana_item = _student_item(ana)
    assert "exam_in_progress_id" not in ana_item
    assert "exam_in_progress_event_id" not in ana_item
    assert int(ana_item["exam_count"]) == 0
    assert _in_progress_of(ana) is None
    # Bia's exam, its mark and its marker are untouched.
    assert _exam_item(bia)["status"] == "IN_PROGRESS"
    assert _student_item(bia)["exam_in_progress_id"] == bia_exam["id"]
    # The pending removal is recorded and the cleanup started, as in an open event.
    assert _pending() == [exam["id"]]
    assert copy_invocations.calls == [
        {
            "FunctionName": CLEANUP_FUNCTION,
            "InvocationType": "Event",
            "Payload": {"exam_id": exam["id"]},
        }
    ]

    outcome = cleanup.handler(copy_invocations.calls[-1]["Payload"], None)

    assert outcome == {"outcome": "DONE", "exams": 1, "discarded": marks, "gone": 0, "uncounted": 0}
    assert answer_repo.list_answer_ids(exam["id"]) == []
    assert _pending() == []
    assert _answer_counts() == [1, 0, 0]  # only Bia's mark is left
    assert answer_repo.list_answer_ids(bia_exam["id"]) == [ITEMS[0].id]


@pytest.mark.parametrize("user", [EXAMINER, MASTER, SENSEI], ids=["examiner", "master", "sensei"])
def test_rn020_any_examiner_removes_in_a_closed_event(students: list[Student], user: User) -> None:
    _attend(students[0])
    _close_by_hand()

    assert _remove(students[0], user=user) == {"statusCode": 204}

    assert _exam_item(students[0]) is None
    assert _counters() == (0, 1)


def test_rn020_closed_event_without_exam_count_still_counts_the_removal(
    students: list[Student],
) -> None:
    """Old data: an event without ``exam_count``; the re-read that answered 400 now retries."""
    ana = students[0]
    _attend(ana)
    table(EVENTS_TABLE_ENV).update_item(Key={"id": EVENT.id}, UpdateExpression="REMOVE exam_count")
    _close_by_hand()

    assert _remove(ana) == {"statusCode": 204}

    assert _counters() == (None, 1)
    assert int(_student_item(ana)["exam_count"]) == 0
    assert _exam_item(ana) is None


# --- the refusals that stay -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("user", "status", "message"),
    [
        (GUARDIAN, 403, "Esta área é dos examinadores"),
        (None, 401, None),
    ],
    ids=["responsavel", "sem-login"],
)
def test_rn020_closed_event_still_refuses_who_is_not_an_examiner(
    students: list[Student],
    copy_invocations: CopyInvocations,
    user: User | None,
    status: int,
    message: str | None,
) -> None:
    _attend(students[0])
    _close_by_hand()
    before = dynamodb_snapshot()

    response = _remove(students[0], user=user)

    assert response["statusCode"] == status
    if message is not None:
        assert response_json(response) == {"message": message}
    assert dynamodb_snapshot() == before
    assert copy_invocations.calls == []


def test_rn020_closed_event_decided_exam_is_409_and_nothing_is_written(
    students: list[Student], copy_invocations: CopyInvocations
) -> None:
    ana, bia, _ = students
    _attend(ana)
    assert _decide(ana)["statusCode"] == 200
    _attend(bia)
    _close_by_hand()
    before = dynamodb_snapshot()

    response = _remove(ana)

    assert response["statusCode"] == 409
    assert response_json(response) == {"message": MSG_EXAM_DECIDED}
    assert dynamodb_snapshot() == before
    assert copy_invocations.calls == []
    # Bia's exam, still in progress, is removed in the same closed event.
    assert _remove(bia) == {"statusCode": 204}


@pytest.mark.parametrize(
    ("event_id", "message"),
    [(EVENT.id, MSG_EXAM_NOT_FOUND), ("nao-existe", "Evento não encontrado")],
    ids=["exame-inexistente", "evento-inexistente"],
)
def test_rn020_closed_event_missing_exam_or_event_is_404(
    students: list[Student], copy_invocations: CopyInvocations, event_id: str, message: str
) -> None:
    ana, bia, _ = students
    _attend(ana)
    _close_by_hand()
    before = dynamodb_snapshot()

    response = _remove(bia, event_id=event_id)

    assert response["statusCode"] == 404
    assert response_json(response) == {"message": message}
    assert dynamodb_snapshot() == before
    assert copy_invocations.calls == []


def test_rn016_closed_event_still_refuses_attendance_and_marking(students: list[Student]) -> None:
    """Only the removal is allowed in a closed event (#210): not the attendance nor the marking."""
    ana, bia, _ = students
    _attend(ana)
    _mark(ana, ITEMS[0].id)
    _close_by_hand()
    before = dynamodb_snapshot()

    refused = [
        _attend_route(bia),
        _mark_route(ana, ITEMS[1].id),
        _mark_route(ana, ITEMS[0].id),
        _unmark_route(ana, ITEMS[0].id),
    ]

    assert MSG_EVENT_CLOSED == "Evento encerrado"
    for response in refused:
        assert response["statusCode"] == 400, response["body"]
        assert response_json(response) == {"message": MSG_EVENT_CLOSED}
    assert dynamodb_snapshot() == before

    assert _remove(ana) == {"statusCode": 204}

    # Removed, Ana is free, but not to attend the closed event again.
    again = _attend_route(ana)
    assert again["statusCode"] == 400
    assert response_json(again) == {"message": "Evento encerrado"}
    assert _exam_item(ana) is None
    assert _counters() == (0, 1)


# --- RN008a: decided or removed ----------------------------------------------------------------


def test_rn008a_closed_event_exam_is_decided_or_removed_and_then_it_closes_again(
    students: list[Student],
) -> None:
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    _close_by_hand()

    decided = _decide(ana, "APPROVED")
    removed = _remove(bia)

    assert decided["statusCode"] == 200, decided["body"]
    assert removed == {"statusCode": 204}
    assert _student_item(ana)["current_belt_id"] == TARGET
    assert "exam_in_progress_id" not in _student_item(ana)
    assert "exam_in_progress_id" not in _student_item(bia)
    assert _counters() == (1, 1)
    # Nothing in progress: reopened, it closes again.
    assert _reopen()["statusCode"] == 200
    closed = _close()
    assert closed["statusCode"] == 200, closed["body"]
    assert _event_item()["status"] == "CLOSED"


def test_rn008a_decision_and_removal_in_a_closed_event_only_one_wins(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, copy_invocations: CopyInvocations
) -> None:
    """The decision lands first: the removal is 409 and nothing is removed."""
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    decided: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_removal_transaction, lambda: decided.append(_decide(ana))))

    response = _remove(ana)

    assert decided[0]["statusCode"] == 200
    assert response["statusCode"] == 409
    assert response_json(response) == {"message": MSG_EXAM_DECIDED}
    assert _exam_item(ana)["status"] == "FAILED"
    assert _counters() == (1, None)
    assert _pending() == []
    assert copy_invocations.calls == []


def test_rn008a_removal_first_in_a_closed_event_makes_the_decision_404(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    removed: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_decision_transaction, lambda: removed.append(_remove(ana))))

    response = _decide(ana, "APPROVED")

    assert removed == [{"statusCode": 204}]
    assert response["statusCode"] == 404
    assert response_json(response) == {"message": MSG_EXAM_NOT_FOUND}
    assert _student_item(ana)["current_belt_id"] == ana.current_belt_id
    assert _counters() == (0, 1)


# --- the event's guards after a removal in a closed event ---------------------------------------


def test_rn020_after_removal_in_closed_event_reopen_and_close_count_only_the_exams_left(
    students: list[Student],
) -> None:
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    _close_by_hand()
    assert _remove(ana) == {"statusCode": 204}

    reopened = _reopen()
    refused = _close()

    assert reopened["statusCode"] == 200, reopened["body"]
    # Only Bia is left in progress: "1 aluno", not 2.
    assert refused["statusCode"] == 409
    assert response_json(refused) == {"message": ONE_IN_PROGRESS}
    assert _event_item()["status"] == "OPEN"

    assert _remove(bia) == {"statusCode": 204}
    closed = _close()

    assert closed["statusCode"] == 200, closed["body"]
    assert _event_item()["status"] == "CLOSED"
    assert _counters() == (0, 2)


def test_rn016_renaming_closed_event_after_the_removal_is_accepted(
    students: list[Student],
) -> None:
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    _close_by_hand()
    assert _remove(ana) == {"statusCode": 204}

    renamed = _rename_closed()

    assert renamed["statusCode"] == 200, renamed["body"]
    stored = _event_item()
    assert (stored["status"], stored["name"]) == ("CLOSED", NEW_NAME)
    # The rename keeps the counters (Bia, an old exam in progress, is still counted).
    assert _counters() == (1, 1)


def test_rn020_closed_event_may_be_deleted_once_its_last_exam_is_removed(
    students: list[Student],
) -> None:
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    _close_by_hand()

    def delete() -> dict[str, Any]:
        return event_handlers.delete_event(api_event(EXAMINER, path={"id": EVENT.id}), None)

    assert _remove(ana) == {"statusCode": 204}
    refused = delete()
    assert _remove(bia) == {"statusCode": 204}
    deleted = delete()

    assert refused["statusCode"] == 409
    assert response_json(refused) == {"message": MSG_EVENT_HAS_EXAMS}
    assert deleted == {"statusCode": 204}
    assert _raw(EVENTS_TABLE_ENV, {"id": EVENT.id}) is None


def test_rn020_student_freed_in_a_closed_event_attends_another_open_event(
    students: list[Student],
) -> None:
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    held = _attend_route(ana, OTHER_EVENT.id)
    assert held["statusCode"] == 409
    assert response_json(held) == {"message": HELD_BY_THE_CLOSED_EVENT}
    assert _in_progress_of(ana)["event_id"] == EVENT.id

    assert _remove(ana) == {"statusCode": 204}
    exam = _attend(ana, OTHER_EVENT.id)

    assert exam["event_id"] == OTHER_EVENT.id
    stored = _student_item(ana)
    assert stored["exam_in_progress_event_id"] == OTHER_EVENT.id
    assert int(stored["exam_count"]) == 1
    assert _in_progress_of(ana)["event_id"] == OTHER_EVENT.id


# --- races with reopening, renaming and closing the same event ----------------------------------


def test_rn020_reopened_while_the_removal_writes_still_removes(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The route read the event closed; another examiner reopens it before the transaction."""
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    reopened: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_removal_transaction, lambda: reopened.append(_reopen())))

    response = _remove(ana)

    assert reopened[0]["statusCode"] == 200, reopened[0]["body"]
    assert response == {"statusCode": 204}
    assert _event_item()["status"] == "OPEN"
    assert _counters() == (0, 1)
    assert "exam_in_progress_id" not in _student_item(ana)
    # Nothing in progress: it closes again.
    assert _close()["statusCode"] == 200


@pytest.mark.parametrize("held", [True, False], ids=["item-preso", "antes-da-gravacao"])
def test_rn020_reopening_meets_the_removal_and_both_go_through(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, no_waits: None, held: bool
) -> None:
    """The removal's transaction holds the closed event when the reopening writes: retried."""
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    removed: list[dict[str, Any]] = []
    answered = _script_event_updates(
        monkeypatch, [(HELD if held else None, lambda: removed.append(_remove(ana)))]
    )

    response = _reopen()

    assert removed == [{"statusCode": 204}]
    assert response["statusCode"] == 200, response["body"]
    assert answered == ([HELD, "moto"] if held else ["moto"])
    assert _event_item()["status"] == "OPEN"
    assert _counters() == (0, 1)
    assert _exam_item(ana) is None


def test_rn020_reopening_held_on_every_attempt_is_409_and_writes_nothing(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, no_waits: None
) -> None:
    """Never 500: the reopening that keeps meeting a transaction answers "try again"."""
    _attend(students[0])
    _close_by_hand()
    before = dynamodb_snapshot()
    answered = _script_event_updates(monkeypatch, [(HELD, None)] * event_repo._MAX_ATTEMPTS)

    response = _reopen()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    assert answered == [HELD] * event_repo._MAX_ATTEMPTS
    assert dynamodb_snapshot() == before
    assert _event_item()["status"] == "CLOSED"


@pytest.mark.parametrize("held", [True, False], ids=["item-preso", "antes-da-gravacao"])
def test_rn016_renaming_closed_event_meets_the_removal_and_both_go_through(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, no_waits: None, held: bool
) -> None:
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    removed: list[dict[str, Any]] = []
    answered = _script_event_updates(
        monkeypatch, [(HELD if held else None, lambda: removed.append(_remove(ana)))]
    )

    response = _rename_closed()

    assert removed == [{"statusCode": 204}]
    assert response["statusCode"] == 200, response["body"]
    assert answered == ([HELD, "moto"] if held else ["moto"])
    stored = _event_item()
    assert (stored["status"], stored["name"]) == ("CLOSED", NEW_NAME)
    assert _counters() == (0, 1)


def test_rn020_removal_while_the_closed_event_is_reopened_and_closed(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reopened and closed before the removal's write: the closing counts Ana and is refused."""
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    raced: list[dict[str, Any]] = []

    def reopen_and_close() -> None:
        raced.append(_reopen())
        raced.append(_close())

    _inject(monkeypatch, _Step(_removal_transaction, reopen_and_close))

    response = _remove(ana)

    assert raced[0]["statusCode"] == 200
    assert raced[1]["statusCode"] == 409
    assert response_json(raced[1]) == {"message": ONE_IN_PROGRESS}
    assert response == {"statusCode": 204}
    assert _event_item()["status"] == "OPEN"
    assert _counters() == (0, 1)
    assert _close()["statusCode"] == 200


def test_rn020_removal_before_the_count_of_closing_a_reopened_event_is_try_again(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The counters were read with Ana in progress; she is removed before the count."""
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    assert _reopen()["statusCode"] == 200
    _inject(monkeypatch, _Step(_closing_count, lambda: _remove(ana)))

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    assert _event_item()["status"] == "OPEN"
    assert _counters() == (0, 1)
    assert _close()["statusCode"] == 200


def test_rn020_removal_before_the_count_and_attendance_before_the_write_never_close(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The ABA of ``exam_count`` in a reopened event: ``exam_removals`` still holds it."""
    ana, bia, _ = students
    _attend(ana)
    _close_by_hand()
    assert _reopen()["statusCode"] == 200
    _inject(
        monkeypatch,
        _Step(_closing_count, lambda: _remove(ana)),
        _Step(_event_write, lambda: _attend(bia)),
    )

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": ONE_IN_PROGRESS}
    assert _event_item()["status"] == "OPEN"
    # exam_count is back to the value the closing read (1): only exam_removals moved.
    assert _counters() == (1, 1)
    assert _exam_item(bia)["status"] == "IN_PROGRESS"
