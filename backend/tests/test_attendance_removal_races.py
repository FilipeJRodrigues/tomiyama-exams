"""Removal of an attendance under concurrency, with many marks, and its background cleanup (RN020).

Card #199, decision of 2026-11-30. What is checked here:

- **Closing the event (RN016, #198).** The closing reads the event's counters
  (strongly consistent), counts the exams in progress (strongly consistent)
  and writes conditioned on the counters read. ``exam_count`` alone had an
  ABA hole once removals subtract from it: a removal between the read and
  the count, then an attendance between the count and the write, bring it
  back to the value read with an exam in progress the count never saw. The
  write is now also conditioned on ``exam_removals``, which only grows.
- **The removal against a marking, a decision, another removal and the
  closing:** never 500, never a decided exam deleted, never a mark of a
  removed exam left counted for good, never a negative counter nor a double
  decrement.
- **Many marks.** The removal is one transaction of at most 4 items whatever
  the number of marks (``TransactWriteItems`` takes 100); the marks go in
  the background, one transaction per mark (the answer and its -1 on
  ``answer_count``), resumable after a stop at any point.
- **Cost:** the calls of the route and of the cleanup.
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
    CopyInvocations,
    api_event,
    belt_id,
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import dates
from domain.answers import ExamAnswer
from domain.events import MSG_EVENT_TRY_AGAIN, EventStatus, ExamEvent
from domain.exams import MSG_EXAM_DECIDED, MSG_EXAM_NOT_FOUND
from domain.requirements import Requirement, RequirementKind
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exam_removal_cleanup as cleanup
from handlers import exams as exam_handlers
from repository import answers as answer_repo
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirements as requirement_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.answers import AnswerDiscard
from repository.tables import (
    ANSWERS_TABLE_ENV,
    EVENTS_TABLE_ENV,
    EXAMS_TABLE_ENV,
    REQUIREMENTS_TABLE_ENV,
    SETTINGS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    DeadlineExceededError,
    table,
)

NOW = "2026-11-30T12:00:00+00:00"
STALE = "2026-11-30T12:15:00+00:00"  # exactly STALE_AFTER_SECONDS after NOW
TODAY = date(2026, 11, 30)
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
EVENT = ExamEvent("event-a", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
OTHER_EVENT = ExamEvent(
    "event-b", "Exame setembro/2027", date(2027, 9, 25), EventStatus.OPEN, NOW, NOW
)
TARGET = belt_id("Cinza/Azul")
MANY = 120  # more marks than one TransactWriteItems could take with their counters
ITEMS = tuple(
    Requirement(
        f"item-{index:03d}",
        TARGET,
        RequirementKind.THEORY if index % 2 else RequirementKind.PRACTICE,
        "Categoria",
        f"Item {index}",
        None,
        index,
    )
    for index in range(1, MANY + 1)
)
ONE_IN_PROGRESS = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)
    monkeypatch.setenv(cleanup.ITEMS_PER_SECOND_ENV, "1000")


@pytest.fixture
def students(seeded: None, copy_invocations: CopyInvocations) -> list[Student]:
    """Two open events, the sensei, ``MANY`` items of Cinza/Azul and Ana, Bia and Caio (Cinza)."""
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


# --- helpers ----------------------------------------------------------------------------


def _path(student: Student, event_id: str = EVENT.id) -> dict[str, str]:
    return {"id": event_id, "student_id": student.id}


def _attend(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _remove(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    return exam_handlers.remove_attendance(api_event(EXAMINER, path=_path(student, event_id)), None)


def _decide(student: Student, result: str = "FAILED") -> dict[str, Any]:
    return exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student), body={"result": result}), None
    )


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


def _mark_many(student: Student, items: tuple[Requirement, ...] = ITEMS) -> str:
    """Mark ``items`` in the student's exam of ``EVENT`` (straight to the repository, for speed)."""
    exam = exam_repo.get_exam(EVENT.id, student.id)
    assert exam is not None
    for item in items:
        answer_repo.save_answer(exam, ExamAnswer(exam.id, item.id, True, EXAMINER.sub, NOW))
    return exam.id


def _close() -> dict[str, Any]:
    return event_handlers.update_event(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"name": EVENT.name, "status": "CLOSED"}),
        None,
    )


def _raw(env: str, key: dict[str, str]) -> dict[str, Any] | None:
    return table(env).get_item(Key=key, ConsistentRead=True).get("Item")


def _event_item() -> dict[str, Any]:
    item = _raw(EVENTS_TABLE_ENV, {"id": EVENT.id})
    assert item is not None
    return item


def _student_item(student: Student) -> dict[str, Any]:
    item = _raw(STUDENTS_TABLE_ENV, {"id": student.id})
    assert item is not None
    return item


def _exam_item(student: Student) -> dict[str, Any] | None:
    return _raw(EXAMS_TABLE_ENV, {"event_id": EVENT.id, "student_id": student.id})


def _answer_counts(items: tuple[Requirement, ...] = ITEMS) -> list[int]:
    counts = []
    for item in items:
        stored = _raw(REQUIREMENTS_TABLE_ENV, {"id": item.id})
        assert stored is not None
        counts.append(int(stored.get("answer_count", 0)))
    return counts


def _pending() -> list[str]:
    return [removal.exam_id for removal in answer_repo.list_pending_removals()]


def _run_cleanup(exam_id: str | None, **options: Any) -> dict[str, Any]:
    options.setdefault("now_iso", NOW)
    options.setdefault("items_per_second", 1000)
    options.setdefault("sleep", lambda _: None)
    return cleanup.clean_removed_exams(exam_id, **options)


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


def _marking_transaction(operation: str, api_params: dict[str, Any]) -> bool:
    return (
        operation == "TransactWriteItems"
        and _writes(api_params, "ConditionCheck", EXAMS_TABLE_ENV)
        and (
            _writes(api_params, "Put", ANSWERS_TABLE_ENV)
            or _writes(api_params, "Delete", ANSWERS_TABLE_ENV)
        )
    )


def _closing_count(operation: str, api_params: dict[str, Any]) -> bool:
    return (
        operation == "Query"
        and api_params.get("TableName") == os.environ[EXAMS_TABLE_ENV]
        and api_params.get("ConsistentRead") is True
        and "IndexName" not in api_params
    )


def _closing_write(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "UpdateItem" and api_params.get("TableName") == os.environ[EVENTS_TABLE_ENV]


# --- the closing of the event: the ABA of exam_count ---------------------------------------


def test_rn020_removal_before_the_count_and_attendance_before_the_write_never_close(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The hole of ``exam_count`` alone: it is back to the value read, with Bia in progress."""
    ana, bia, _ = students
    _attend(ana)
    _inject(
        monkeypatch,
        _Step(_closing_count, lambda: _remove(ana)),
        _Step(_closing_write, lambda: _attend(bia)),
    )

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": ONE_IN_PROGRESS}
    stored = _event_item()
    assert stored["status"] == "OPEN"
    # exam_count is the value the closing read (1): only exam_removals moved.
    assert (int(stored["exam_count"]), int(stored["exam_removals"])) == (1, 1)
    assert _exam_item(bia)["status"] == "IN_PROGRESS"


def test_rn020_attendance_and_its_removal_between_count_and_write_are_try_again(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The +1 and -1 of the same exam cancel out on exam_count; the closing is refused anyway."""
    ana, _, caio = students
    _attend(caio)
    assert _decide(caio)["statusCode"] == 200

    def attend_and_remove() -> None:
        _attend(ana)
        assert _remove(ana) == {"statusCode": 204}

    _inject(monkeypatch, _Step(_closing_write, attend_and_remove))

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    stored = _event_item()
    assert stored["status"] == "OPEN"
    assert int(stored["exam_count"]) == 1
    # Repeated, nothing is in progress and it is written.
    assert _close()["statusCode"] == 200
    assert _event_item()["status"] == "CLOSED"


def test_rn020_two_attendances_and_one_removal_between_count_and_write(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana, bia, caio = students
    _attend(caio)
    assert _decide(caio)["statusCode"] == 200

    def attend_two_remove_one() -> None:
        _attend(ana)
        _attend(bia)
        assert _remove(ana) == {"statusCode": 204}

    _inject(monkeypatch, _Step(_closing_write, attend_two_remove_one))

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": ONE_IN_PROGRESS}
    assert _event_item()["status"] == "OPEN"


def test_rn020_removal_between_the_read_and_the_count_alone_is_try_again(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    _inject(monkeypatch, _Step(_closing_count, lambda: _remove(ana)))

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    assert _event_item()["status"] == "OPEN"
    assert _close()["statusCode"] == 200


def test_rn020_closing_write_checks_both_counters(students: list[Student]) -> None:
    closing = replace(EVENT, status=EventStatus.CLOSED)
    counters = event_repo.get_exam_counters(EVENT.id)
    assert (counters.exam_count, counters.exam_removals) == (None, None)
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET exam_count = :zero",
        ExpressionAttributeValues={":zero": 0},
    )
    assert event_repo.close_event(closing, counters) is False
    counters = event_repo.get_exam_counters(EVENT.id)
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="ADD exam_removals :one",
        ExpressionAttributeValues={":one": 1},
    )
    assert event_repo.close_event(closing, counters) is False
    assert _event_item()["status"] == "OPEN"

    assert event_repo.close_event(closing, event_repo.get_exam_counters(EVENT.id)) is True
    assert _event_item()["status"] == "CLOSED"


# --- the removal against the other writes ----------------------------------------------------


def test_rn020_two_simultaneous_removals_one_204_one_404(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, copy_invocations: CopyInvocations
) -> None:
    ana = students[0]
    exam = _attend(ana)
    inner: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_removal_transaction, lambda: inner.append(_remove(ana))))

    outer = _remove(ana)

    assert inner == [{"statusCode": 204}]
    assert outer["statusCode"] == 404
    assert response_json(outer) == {"message": MSG_EXAM_NOT_FOUND}
    stored = _event_item()
    assert (int(stored["exam_count"]), int(stored["exam_removals"])) == (0, 1)
    assert int(_student_item(ana)["exam_count"]) == 0
    assert _pending() == [exam["id"]]
    assert [call["Payload"] for call in copy_invocations.calls] == [{"exam_id": exam["id"]}]


def test_rn020_decision_first_wins_and_the_removal_is_409(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, copy_invocations: CopyInvocations
) -> None:
    ana = students[0]
    _attend(ana)
    decided: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_removal_transaction, lambda: decided.append(_decide(ana))))

    response = _remove(ana)

    assert decided[0]["statusCode"] == 200
    assert response["statusCode"] == 409
    assert response_json(response) == {"message": MSG_EXAM_DECIDED}
    assert _exam_item(ana)["status"] == "FAILED"
    stored = _event_item()
    assert int(stored["exam_count"]) == 1 and "exam_removals" not in stored
    assert int(_student_item(ana)["exam_count"]) == 1
    assert _pending() == []
    assert copy_invocations.calls == []


def test_rn020_removal_first_wins_and_the_decision_is_404(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    removed: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_decision_transaction, lambda: removed.append(_remove(ana))))

    response = _decide(ana, "APPROVED")

    assert removed == [{"statusCode": 204}]
    assert response["statusCode"] == 404
    assert response_json(response) == {"message": MSG_EXAM_NOT_FOUND}
    assert _exam_item(ana) is None
    stored = _student_item(ana)
    assert stored["current_belt_id"] == ana.current_belt_id  # no approval applied
    assert int(stored["exam_count"]) == 0


def test_rn020_mark_written_first_is_deleted_by_the_cleanup(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    exam = _attend(ana)
    marked: list[dict[str, Any]] = []
    _inject(
        monkeypatch,
        _Step(_removal_transaction, lambda: marked.append(_mark_route(ana, ITEMS[0].id))),
    )

    response = _remove(ana)

    assert marked[0]["statusCode"] == 200
    assert response == {"statusCode": 204}
    assert _answer_counts(ITEMS[:1]) == [1]
    assert _run_cleanup(exam["id"])["discarded"] == 1
    assert _answer_counts(ITEMS[:1]) == [0]
    assert answer_repo.list_answer_ids(exam["id"]) == []


def test_rn020_mark_after_the_removal_is_404_and_writes_nothing(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    exam = _attend(ana)
    removed: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_marking_transaction, lambda: removed.append(_remove(ana))))

    response = _mark_route(ana, ITEMS[0].id)

    assert removed == [{"statusCode": 204}]
    assert response["statusCode"] == 404
    assert response_json(response) == {"message": MSG_EXAM_NOT_FOUND}
    assert answer_repo.list_answer_ids(exam["id"]) == []
    assert _answer_counts(ITEMS[:1]) == [0]
    assert _run_cleanup(exam["id"]) == {
        "outcome": "DONE",
        "exams": 1,
        "discarded": 0,
        "gone": 0,
        "uncounted": 0,
    }
    assert _pending() == []


def test_rn020_unmark_after_the_removal_is_404_and_never_discounts_twice(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    exam = _attend(ana)
    assert _mark_route(ana, ITEMS[0].id)["statusCode"] == 200
    removed: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_marking_transaction, lambda: removed.append(_remove(ana))))

    response = _unmark_route(ana, ITEMS[0].id)

    assert removed == [{"statusCode": 204}]
    assert response["statusCode"] == 404
    assert response_json(response) == {"message": MSG_EXAM_NOT_FOUND}
    assert _answer_counts(ITEMS[:1]) == [1]
    _run_cleanup(exam["id"])
    assert _answer_counts(ITEMS[:1]) == [0]


def test_rn020_closing_first_is_refused_and_the_removal_goes_through(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    closing: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_removal_transaction, lambda: closing.append(_close())))

    response = _remove(ana)

    assert closing[0]["statusCode"] == 409
    assert response_json(closing[0]) == {"message": ONE_IN_PROGRESS}
    assert response == {"statusCode": 204}
    assert _close()["statusCode"] == 200


def test_rn020_closed_meanwhile_still_removes(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, copy_invocations: CopyInvocations
) -> None:
    """Old data: the event closes (by hand) between the route's reads and its write.

    Until #210 this answered 400 "Evento encerrado"; since the decision of
    2026-12-02 the removal is allowed in a closed event, so it goes through.
    """
    ana = students[0]
    exam = _attend(ana)

    def close_by_hand() -> None:
        table(EVENTS_TABLE_ENV).update_item(
            Key={"id": EVENT.id},
            UpdateExpression="SET #status = :closed",
            ExpressionAttributeNames={"#status": "status"},
            ExpressionAttributeValues={":closed": "CLOSED"},
        )

    _inject(monkeypatch, _Step(_removal_transaction, close_by_hand))

    response = _remove(ana)

    assert response == {"statusCode": 204}
    assert _exam_item(ana) is None
    stored = _event_item()
    assert stored["status"] == "CLOSED"
    assert (int(stored["exam_count"]), int(stored["exam_removals"])) == (0, 1)
    assert "exam_in_progress_event_id" not in _student_item(ana)
    assert _pending() == [exam["id"]]
    assert [call["Payload"] for call in copy_invocations.calls] == [{"exam_id": exam["id"]}]


def test_rn020_student_changed_meanwhile_is_planned_again(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The student's counter moves between the read and the write: the removal reads again."""
    ana = students[0]
    _attend(ana)

    def bump() -> None:
        table(STUDENTS_TABLE_ENV).update_item(
            Key={"id": ana.id},
            UpdateExpression="ADD exam_count :one",
            ExpressionAttributeValues={":one": 1},
        )

    original = exam_repo._removal_items
    calls: list[int] = []

    def planned(*args: Any) -> list[dict[str, Any]]:
        calls.append(1)
        items = original(*args)
        if len(calls) == 1:
            # The plan was made from the read; the student changes before the write.
            student_update = items[-1]["Update"]
            student_update["ConditionExpression"] += " AND exam_count = :stale"
            student_update["ExpressionAttributeValues"][":stale"] = 1
            bump()
        return items

    monkeypatch.setattr(exam_repo, "_removal_items", planned)

    response = _remove(ana)

    assert response == {"statusCode": 204}
    assert len(calls) == 2
    assert int(_student_item(ana)["exam_count"]) == 1


# --- many marks ------------------------------------------------------------------------------


def _record_transactions(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    recorded: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "TransactWriteItems":
            recorded.append(api_params)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return recorded


def test_rn020_removal_with_more_than_100_marks_is_one_small_transaction(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    exam_id = _mark_many(ana)
    bia_exam_id = _mark_many(bia, ITEMS[:10])
    assert _answer_counts()[:12] == [2] * 10 + [1] * 2
    recorded = _record_transactions(monkeypatch)

    response = _remove(ana)

    assert response == {"statusCode": 204}
    assert len(recorded) == 1
    assert [next(iter(entry)) for entry in recorded[0]["TransactItems"]] == [
        "Delete",  # the exam
        "Update",  # the event
        "Put",  # the pending removal
        "Update",  # the student
    ]
    assert len(answer_repo.list_answer_ids(exam_id)) == MANY

    outcome = _run_cleanup(exam_id)

    assert outcome == {"outcome": "DONE", "exams": 1, "discarded": MANY, "gone": 0, "uncounted": 0}
    assert answer_repo.list_answer_ids(exam_id) == []
    assert _answer_counts() == [1] * 10 + [0] * (MANY - 10)
    assert len(answer_repo.list_answer_ids(bia_exam_id)) == 10
    assert _pending() == []


class FakeClock:
    """Monotonic clock moved only by ``sleep``."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def test_rn020_cleanup_stopped_midway_resumes_without_discounting_twice(
    students: list[Student],
) -> None:
    """The cleanup's Lambda stops in the middle (deadline); the retry finishes the rest."""
    ana = students[0]
    _attend(ana)
    exam_id = _mark_many(ana)
    assert _remove(ana) == {"statusCode": 204}
    clock = FakeClock()

    with pytest.raises(DeadlineExceededError):
        _run_cleanup(exam_id, items_per_second=1, sleep=clock.sleep, clock=clock, deadline=49.5)

    left = answer_repo.list_answer_ids(exam_id)
    counts = _answer_counts()
    assert len(left) == MANY - 50
    assert counts.count(0) == 50 and counts.count(1) == MANY - 50
    # Every deleted answer is discounted, every answer left is still counted.
    assert {item.id for item, count in zip(ITEMS, counts, strict=True) if count} == set(left)
    # The removal itself is complete: the student is free, the exam gone.
    assert "exam_in_progress_id" not in _student_item(ana)
    assert _exam_item(ana) is None
    assert _pending() == [exam_id]

    outcome = cleanup.handler({"exam_id": exam_id}, None)  # Lambda's retry, same event

    assert outcome == {
        "outcome": "DONE",
        "exams": 1,
        "discarded": MANY - 50,
        "gone": 0,
        "uncounted": 0,
    }
    assert _answer_counts() == [0] * MANY
    assert _pending() == []


def test_rn020_two_cleanup_runs_at_once_never_discount_twice(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    exam_id = _mark_many(ana)
    assert _remove(ana) == {"statusCode": 204}
    original = answer_repo.discard_answer
    calls: list[int] = []
    other: list[dict[str, Any]] = []

    def discard(*args: Any, **kwargs: Any) -> AnswerDiscard:
        calls.append(1)
        if len(calls) == 10:
            # Another run (a Lambda retry, or a later removal) does everything meanwhile.
            other.append(_run_cleanup(None))
        return original(*args, **kwargs)

    monkeypatch.setattr(answer_repo, "discard_answer", discard)

    first = _run_cleanup(exam_id)

    assert other[0]["discarded"] == MANY - 9
    assert first["discarded"] == 9
    assert first["gone"] == MANY - 9
    assert first["discarded"] + other[0]["discarded"] == MANY
    assert _answer_counts() == [0] * MANY
    assert _pending() == []


def test_rn020_lambda_stopped_after_the_transaction_is_finished_by_a_later_removal(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, copy_invocations: CopyInvocations
) -> None:
    """The route dies right after the commit, before starting the cleanup (timeout of 10 s)."""
    ana, bia, _ = students
    _attend(ana)
    _attend(bia)
    ana_exam = _mark_many(ana, ITEMS[:5])
    bia_exam = _mark_many(bia, ITEMS[5:8])

    def killed(exam_id: str) -> bool:
        raise RuntimeError("Task timed out after 10.00 seconds")

    started = answer_repo.start_cleanup
    monkeypatch.setattr(answer_repo, "start_cleanup", killed)
    crashed = _remove(ana)
    monkeypatch.setattr(answer_repo, "start_cleanup", started)

    # What the client saw is an error, but the removal is complete.
    assert crashed["statusCode"] == 500
    assert _exam_item(ana) is None
    assert "exam_in_progress_id" not in _student_item(ana)
    assert _pending() == [ana_exam]
    # A run for another removal right away leaves Ana's to its own run...
    assert _remove(bia) == {"statusCode": 204}
    assert _run_cleanup(bia_exam)["exams"] == 1
    assert _pending() == [ana_exam]
    assert _answer_counts(ITEMS[:5]) == [1] * 5
    # ...and takes it once it is STALE_AFTER_SECONDS old.
    assert _run_cleanup(bia_exam, now_iso=STALE) == {
        "outcome": "DONE",
        "exams": 1,
        "discarded": 5,
        "gone": 0,
        "uncounted": 0,
    }
    assert _answer_counts(ITEMS[:8]) == [0] * 8
    assert _pending() == []


# --- discard of one answer ---------------------------------------------------------------------


def _orphan(requirement_id: str, exam_id: str = "exam-removed") -> None:
    table(ANSWERS_TABLE_ENV).put_item(
        Item={
            "exam_id": exam_id,
            "requirement_id": requirement_id,
            "event_id": EVENT.id,
            "student_id": "student-1",
            "correct": True,
            "marked_by": EXAMINER.sub,
            "marked_at": NOW,
        }
    )


def test_rn020_discard_never_makes_answer_count_negative(students: list[Student]) -> None:
    _orphan(ITEMS[0].id)  # its counter is 0: data the API never writes
    _orphan("nao-existe")

    assert answer_repo.discard_answer("exam-removed", ITEMS[0].id) is AnswerDiscard.UNCOUNTED
    assert answer_repo.discard_answer("exam-removed", "nao-existe") is AnswerDiscard.UNCOUNTED
    assert answer_repo.discard_answer("exam-removed", ITEMS[0].id) is AnswerDiscard.GONE

    assert _answer_counts(ITEMS[:1]) == [0]
    assert _raw(REQUIREMENTS_TABLE_ENV, {"id": "nao-existe"}) is None
    assert answer_repo.list_answer_ids("exam-removed") == []


def test_rn020_discard_in_conflict_until_the_deadline_writes_nothing(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    _orphan(ITEMS[0].id)
    table(REQUIREMENTS_TABLE_ENV).update_item(
        Key={"id": ITEMS[0].id},
        UpdateExpression="SET answer_count = :one",
        ExpressionAttributeValues={":one": 1},
    )
    original = BaseClient._make_api_call
    attempts: list[int] = []

    def conflicting(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "TransactWriteItems":
            attempts.append(1)
            reason = "TransactionConflict" if len(attempts) % 2 else "ThrottlingError"
            raise ClientError(
                {
                    "Error": {"Code": "TransactionCanceledException", "Message": "busy"},
                    "CancellationReasons": [{"Code": reason}, {"Code": "None"}],
                },
                operation_name,
            )
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", conflicting)
    clock = FakeClock()

    with pytest.raises(DeadlineExceededError):
        answer_repo.discard_answer(
            "exam-removed", ITEMS[0].id, deadline=30, sleep=clock.sleep, clock=clock
        )

    monkeypatch.setattr(BaseClient, "_make_api_call", original)
    assert len(attempts) > 2
    assert answer_repo.list_answer_ids("exam-removed") == [ITEMS[0].id]
    assert _answer_counts(ITEMS[:1]) == [1]


def test_rn020_cleanup_handler_refuses_an_invalid_event(students: list[Student]) -> None:
    assert cleanup.handler({"exam_id": 7}, None) == {"outcome": "INVALID_EVENT"}
    assert cleanup.handler({"exam_id": ""}, None) == {"outcome": "INVALID_EVENT"}
    # Several exams at once (#211): a non-empty list of non-empty texts, without exam_id.
    for invalid in (
        {"exam_ids": []},
        {"exam_ids": None},
        {"exam_ids": "exam-1"},
        {"exam_ids": {"exam-1": True}},
        {"exam_ids": [""]},
        {"exam_ids": [7]},
        {"exam_ids": [None]},
        {"exam_ids": [["exam-1"]]},
        {"exam_ids": ["exam-1", ""]},
        {"exam_ids": ["exam-1"], "exam_id": "exam-1"},
        {"exam_ids": ["exam-1"], "exam_id": None},
    ):
        assert cleanup.handler(invalid, None) == {"outcome": "INVALID_EVENT"}, invalid
    # Without an exam id (a run started by hand), every pending removal.
    assert cleanup.handler({}, None)["outcome"] == "DONE"
    assert cleanup.handler(None, None)["outcome"] == "DONE"


def test_rn020_cleanup_deadline_comes_from_the_lambda_context() -> None:
    class Context:
        @staticmethod
        def get_remaining_time_in_millis() -> int:
            return 900_000

    deadline = cleanup._deadline(Context())

    assert deadline is not None
    assert cleanup._deadline(None) is None


# --- cost ----------------------------------------------------------------------------------------


def _record_calls(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str, int]]:
    """(operation, table, items in the transaction) of every DynamoDB call and ``Invoke``."""
    recorded: list[tuple[str, str, int]] = []
    original = BaseClient._make_api_call
    names = {
        os.environ[env]: env
        for env in (
            ANSWERS_TABLE_ENV,
            EVENTS_TABLE_ENV,
            EXAMS_TABLE_ENV,
            REQUIREMENTS_TABLE_ENV,
            STUDENTS_TABLE_ENV,
        )
    }

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        tables = sorted(names.get(name, name) for name in dynamodb_tables_of(api_params))
        size = len(api_params.get("TransactItems", []))
        recorded.append((operation_name, ",".join(tables), size))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return recorded


def test_rn020_route_cost_does_not_grow_with_the_marks(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    _mark_many(ana)
    recorded = _record_calls(monkeypatch)

    assert _remove(ana) == {"statusCode": 204}

    assert recorded == [
        ("GetItem", EVENTS_TABLE_ENV, 0),
        ("GetItem", EXAMS_TABLE_ENV, 0),
        ("GetItem", STUDENTS_TABLE_ENV, 0),
        (
            "TransactWriteItems",
            ",".join(
                sorted((ANSWERS_TABLE_ENV, EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, STUDENTS_TABLE_ENV))
            ),
            4,
        ),
        ("Invoke", "", 0),
    ]


def test_rn020_cleanup_cost_is_one_transaction_per_mark(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    _attend(ana)
    exam_id = _mark_many(ana, ITEMS[:7])
    assert _remove(ana) == {"statusCode": 204}
    recorded = _record_calls(monkeypatch)

    _run_cleanup(exam_id)

    both = ",".join(sorted((ANSWERS_TABLE_ENV, REQUIREMENTS_TABLE_ENV)))
    assert recorded == [
        ("Query", ANSWERS_TABLE_ENV, 0),  # the pending removals
        ("Query", ANSWERS_TABLE_ENV, 0),  # the exam's answers
        *[("TransactWriteItems", both, 2)] * 7,
        ("Query", ANSWERS_TABLE_ENV, 0),  # none left
        ("DeleteItem", ANSWERS_TABLE_ENV, 0),  # the pending removal
    ]
