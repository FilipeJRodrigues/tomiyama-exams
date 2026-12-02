"""Closing an event removing its attendances, under concurrency (RN016, RN020; #211).

``POST /events/{id}/close`` reads the event with its counters, then the
event's exams (both strongly consistent), compares the exams in progress with
the list of the request and writes one transaction: the event's update
conditioned on it being open with the counters read, and per student the
exam's delete conditioned on the same exam still in progress, the pending
removal and the student's update. Here, each concurrent write lands between
those reads and the transaction (``_inject``), and the answer must be the one
of the decision of 2026-12-02: never an event closed with an exam in
progress, never an exam deleted with the event still open, never a decided
exam deleted, never a counter moved twice, never 500.
"""

import os
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from conftest import (
    EXAMINER,
    CopyInvocations,
    api_event,
    belt_id,
    make_student,
    response_json,
)

from domain import dates
from domain.events import EventStatus, ExamEvent
from domain.requirements import Requirement, RequirementKind
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exam_removal_cleanup as cleanup
from handlers import exams as exam_handlers
from repository import answers as answer_repo
from repository import events as event_repo
from repository import requirements as requirement_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import (
    EVENTS_TABLE_ENV,
    EXAMS_TABLE_ENV,
    REQUIREMENTS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    table,
)

NOW = "2026-12-02T12:00:00+00:00"
TODAY = date(2026, 12, 2)
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
EVENT = ExamEvent("event-a", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
TARGET = belt_id("Cinza/Azul")
ITEMS = tuple(
    Requirement(
        f"t{index}", TARGET, RequirementKind.THEORY, "Vocabulário", f"Item {index}", None, index
    )
    for index in range(1, 4)
)
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
LIST_CHANGED = "A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar."
ALREADY_CLOSED = "O evento já está encerrado."
EXAM_NOT_FOUND = "Exame não encontrado"


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)
    monkeypatch.setenv(cleanup.ITEMS_PER_SECOND_ENV, "1000")


@pytest.fixture
def students(seeded: None, copy_invocations: CopyInvocations) -> list[Student]:
    """``EVENT`` open, the sensei, the items of Cinza/Azul and Ana, Bia and Caio (Cinza)."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    event_repo.create_event(EVENT)
    for item in ITEMS:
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


def _remove(student: Student) -> dict[str, Any]:
    return exam_handlers.remove_attendance(api_event(EXAMINER, path=_path(student)), None)


def _decide(student: Student) -> dict[str, Any]:
    return exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student), body={"result": "FAILED"}), None
    )


def _mark(student: Student, requirement_id: str) -> dict[str, Any]:
    return exam_handlers.mark_answer(
        api_event(
            EXAMINER,
            path={**_path(student), "requirement_id": requirement_id},
            body={"correct": True},
        ),
        None,
    )


def _unmark(student: Student, requirement_id: str) -> dict[str, Any]:
    return exam_handlers.unmark_answer(
        api_event(EXAMINER, path={**_path(student), "requirement_id": requirement_id}), None
    )


def _listed(*exams: dict[str, Any]) -> list[dict[str, str]]:
    return [{"student_id": exam["student_id"], "exam_id": exam["id"]} for exam in exams]


def _close(removals: list[dict[str, str]]) -> dict[str, Any]:
    return event_handlers.close_with_removals(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"remove_attendance_of": removals}), None
    )


def _raw(env: str, key: dict[str, str]) -> dict[str, Any] | None:
    return table(env).get_item(Key=key, ConsistentRead=True).get("Item")


def _event_item() -> dict[str, Any] | None:
    return _raw(EVENTS_TABLE_ENV, {"id": EVENT.id})


def _status() -> str:
    item = _event_item()
    assert item is not None
    return item["status"]


def _counters() -> tuple[int | None, int | None]:
    item = _event_item()
    assert item is not None

    def value(name: str) -> int | None:
        return int(item[name]) if name in item else None

    return value("exam_count"), value("exam_removals")


def _student_item(student: Student) -> dict[str, Any]:
    item = _raw(STUDENTS_TABLE_ENV, {"id": student.id})
    assert item is not None
    return item


def _exam_item(student: Student) -> dict[str, Any] | None:
    return _raw(EXAMS_TABLE_ENV, {"event_id": EVENT.id, "student_id": student.id})


def _answer_count(requirement_id: str) -> int:
    item = _raw(REQUIREMENTS_TABLE_ENV, {"id": requirement_id})
    assert item is not None
    return int(item.get("answer_count", 0))


def _pending() -> list[str]:
    return [removal.exam_id for removal in answer_repo.list_pending_removals()]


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


def _record(
    monkeypatch: pytest.MonkeyPatch, matches: Callable[[str, dict[str, Any]], bool]
) -> list[dict[str, Any]]:
    """Record the calls ``matches`` accepts (they still go on)."""
    calls: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if matches(operation_name, api_params):
            calls.append(api_params)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return calls


def _exams_read(operation: str, api_params: dict[str, Any]) -> bool:
    """The closing's strongly consistent query of the event's exams."""
    return (
        operation == "Query"
        and api_params.get("TableName") == os.environ[EXAMS_TABLE_ENV]
        and api_params.get("ConsistentRead") is True
        and "IndexName" not in api_params
    )


def _students_read(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "BatchGetItem" and os.environ[STUDENTS_TABLE_ENV] in api_params.get(
        "RequestItems", {}
    )


def _closing_write(operation: str, api_params: dict[str, Any]) -> bool:
    """The closing transaction: the event's update to ``CLOSED``."""
    return operation == "TransactWriteItems" and any(
        entry.get("Update", {}).get("TableName") == os.environ[EVENTS_TABLE_ENV]
        and ":closed" in entry["Update"].get("ExpressionAttributeValues", {})
        for entry in api_params.get("TransactItems", [])
    )


def _assert_nothing_closed_nor_removed(copy_invocations: CopyInvocations) -> None:
    assert _status() == "OPEN"
    assert copy_invocations.calls == []
    assert _pending() == []


# --- an attendance after the reads ----------------------------------------------------------


@pytest.mark.parametrize(
    "when", [_exams_read, _closing_write], ids=["before count", "before write"]
)
def test_rn016_close_race_attendance_after_the_event_read_is_list_changed(
    students: list[Student],
    copy_invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    when: Callable[[str, dict[str, Any]], bool],
) -> None:
    ana, bia, _ = students
    ana_exam = _attend(ana)
    _inject(monkeypatch, _Step(when, lambda: _attend(bia)))

    response = _close(_listed(ana_exam))

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": LIST_CHANGED}
    _assert_nothing_closed_nor_removed(copy_invocations)
    assert _counters() == (2, None)
    for student in (ana, bia):
        assert _exam_item(student)["status"] == "IN_PROGRESS"
        assert int(_student_item(student)["exam_count"]) == 1
    assert _student_item(ana)["exam_in_progress_id"] == ana_exam["id"]


def test_rn016_close_race_attendance_and_its_removal_before_the_write_are_try_again(
    students: list[Student], copy_invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ABA: ``exam_count`` is back to the value read; ``exam_removals`` refuses the write."""
    ana, bia, _ = students
    ana_exam = _attend(ana)

    def attend_and_remove() -> None:
        _attend(bia)
        assert _remove(bia) == {"statusCode": 204}

    _inject(monkeypatch, _Step(_closing_write, attend_and_remove))

    response = _close(_listed(ana_exam))

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert _status() == "OPEN"
    assert _counters() == (1, 1)
    assert _exam_item(ana)["status"] == "IN_PROGRESS"
    # Only Bia's removal started a cleanup, of her exam alone.
    assert len(copy_invocations.calls) == 1
    assert set(copy_invocations.calls[0]["Payload"]) == {"exam_id"}
    assert copy_invocations.calls[0]["Payload"]["exam_id"] != ana_exam["id"]
    # Repeated, the list is the same and nothing moved: it closes.
    repeated = _close(_listed(ana_exam))
    assert repeated["statusCode"] == 200, repeated["body"]
    assert _status() == "CLOSED"
    assert _counters() == (0, 2)
    assert copy_invocations.calls[-1]["Payload"] == {"exam_ids": [ana_exam["id"]]}


# --- a listed exam changed after the reads ----------------------------------------------------


def test_rn016_close_race_decision_of_a_listed_student_is_list_changed(
    students: list[Student], copy_invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The decision does not move the counters: the exam's delete refuses the transaction."""
    ana, bia, _ = students
    exams = [_attend(ana), _attend(bia)]
    decided: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_closing_write, lambda: decided.append(_decide(ana))))

    response = _close(_listed(*exams))

    assert decided[0]["statusCode"] == 200, decided[0]["body"]
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": LIST_CHANGED}
    _assert_nothing_closed_nor_removed(copy_invocations)
    # The decision is kept; Bia's attendance is not removed either (all or nothing).
    assert _exam_item(ana)["status"] == "FAILED"
    assert _exam_item(bia)["status"] == "IN_PROGRESS"
    assert _student_item(bia)["exam_in_progress_id"] == exams[1]["id"]
    assert _counters() == (2, None)
    assert int(_student_item(ana)["exam_count"]) == 1


def test_rn016_close_race_manual_removal_of_a_listed_student_counts_once(
    students: list[Student], copy_invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    ana, bia, _ = students
    ana_exam, bia_exam = _attend(ana), _attend(bia)
    removed: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_closing_write, lambda: removed.append(_remove(ana))))

    response = _close(_listed(ana_exam, bia_exam))

    assert removed == [{"statusCode": 204}]
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": LIST_CHANGED}
    assert _status() == "OPEN"
    # Only the manual removal moved the counters, once.
    assert _counters() == (1, 1)
    assert int(_student_item(ana)["exam_count"]) == 0
    assert _exam_item(bia)["status"] == "IN_PROGRESS"
    assert int(_student_item(bia)["exam_count"]) == 1
    assert _pending() == [ana_exam["id"]]
    assert [call["Payload"] for call in copy_invocations.calls] == [{"exam_id": ana_exam["id"]}]


@pytest.mark.parametrize(
    "when", [_exams_read, _closing_write], ids=["before count", "before write"]
)
def test_rn016_close_race_removed_and_confirmed_again_is_list_changed(
    students: list[Student],
    copy_invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    when: Callable[[str, dict[str, Any]], bool],
) -> None:
    """Same student, another exam (``exam_id``): the window showed the old one."""
    ana = students[0]
    old = _attend(ana)
    again: list[dict[str, Any]] = []

    def remove_and_attend() -> None:
        assert _remove(ana) == {"statusCode": 204}
        again.append(_attend(ana))

    _inject(monkeypatch, _Step(when, remove_and_attend))

    response = _close(_listed(old))

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": LIST_CHANGED}
    assert _status() == "OPEN"
    assert again[0]["id"] != old["id"]
    assert _exam_item(ana)["id"] == again[0]["id"]
    assert _exam_item(ana)["status"] == "IN_PROGRESS"
    assert _counters() == (1, 1)
    assert _student_item(ana)["exam_in_progress_id"] == again[0]["id"]
    assert int(_student_item(ana)["exam_count"]) == 1
    assert _pending() == [old["id"]]


# --- the event changed after the reads --------------------------------------------------------


def test_rn016_close_race_two_closings_one_200_one_409(
    students: list[Student], copy_invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    ana, bia, _ = students
    exams = [_attend(ana), _attend(bia)]
    inner: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_closing_write, lambda: inner.append(_close(_listed(*exams)))))

    outer = _close(_listed(*exams))

    assert inner[0]["statusCode"] == 200, inner[0]["body"]
    assert outer["statusCode"] == 409, outer["body"]
    assert response_json(outer) == {"message": ALREADY_CLOSED}
    assert _status() == "CLOSED"
    # Removed once: the counters of the event and of each student moved once.
    assert _counters() == (0, 2)
    for student in (ana, bia):
        assert int(_student_item(student)["exam_count"]) == 0
    assert sorted(_pending()) == sorted(exam["id"] for exam in exams)
    assert [call["Payload"] for call in copy_invocations.calls] == [
        {"exam_ids": [exam["id"] for exam in exams]}
    ]


def test_rn016_close_race_event_deleted_before_the_write_is_404(
    students: list[Student], copy_invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = students[0]
    exam = _attend(ana)

    def remove_and_delete_the_event() -> None:
        assert _remove(ana) == {"statusCode": 204}
        deleted = event_handlers.delete_event(api_event(EXAMINER, path={"id": EVENT.id}), None)
        assert deleted == {"statusCode": 204}

    _inject(monkeypatch, _Step(_closing_write, remove_and_delete_the_event))

    response = _close(_listed(exam))

    assert response["statusCode"] == 404, response["body"]
    assert response_json(response) == {"message": "Evento não encontrado"}
    # The closing wrote nothing: no event brought back, no second pending removal.
    assert _event_item() is None
    assert _pending() == [exam["id"]]
    assert [call["Payload"] for call in copy_invocations.calls] == [{"exam_id": exam["id"]}]


def test_rn016_close_race_event_renamed_before_the_write_keeps_the_new_name(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The closing never writes the name: a rename at the same instant is kept."""
    exam = _attend(students[0])

    def rename() -> None:
        renamed = event_handlers.update_event(
            api_event(
                EXAMINER, path={"id": EVENT.id}, body={"name": "Exame renomeado", "status": "OPEN"}
            ),
            None,
        )
        assert renamed["statusCode"] == 200, renamed["body"]

    _inject(monkeypatch, _Step(_closing_write, rename))

    response = _close(_listed(exam))

    assert response["statusCode"] == 200, response["body"]
    item = _event_item()
    assert item is not None
    assert (item["name"], item["status"]) == ("Exame renomeado", "CLOSED")


# --- a student changed, a transaction holding the event --------------------------------------


def test_rn020_close_race_student_changed_after_the_read_plans_again(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The student's condition fails: the students are read again and the transaction planned."""
    ana = students[0]
    exam = _attend(ana)

    def counter_to_zero() -> None:
        table(STUDENTS_TABLE_ENV).update_item(
            Key={"id": ana.id},
            UpdateExpression="SET exam_count = :zero",
            ExpressionAttributeValues={":zero": 0},
        )

    _inject(monkeypatch, _Step(_closing_write, counter_to_zero))
    reads = _record(monkeypatch, _students_read)
    writes = _record(monkeypatch, _closing_write)

    response = _close(_listed(exam))

    assert response["statusCode"] == 200, response["body"]
    assert (len(reads), len(writes)) == (2, 1 + 1)
    assert all(read["RequestItems"]["test-students"]["ConsistentRead"] is True for read in reads)
    stored = _student_item(ana)
    assert int(stored["exam_count"]) == 0  # never -1
    assert "exam_in_progress_id" not in stored
    assert _counters() == (0, 1)
    assert _status() == "CLOSED"


def test_rn020_close_race_mark_before_the_write_goes_with_the_exam(
    students: list[Student], copy_invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A mark written after the window was read: the marking does not move the counters."""
    ana = students[0]
    exam = _attend(ana)
    assert _mark(ana, ITEMS[0].id)["statusCode"] == 200
    marked: list[dict[str, Any]] = []
    _inject(monkeypatch, _Step(_closing_write, lambda: marked.append(_mark(ana, ITEMS[1].id))))

    response = _close(_listed(exam))

    assert marked[0]["statusCode"] == 200, marked[0]["body"]
    assert response["statusCode"] == 200, response["body"]
    assert len(answer_repo.list_answer_ids(exam["id"])) == 2
    outcome = cleanup.handler(copy_invocations.calls[-1]["Payload"], None)
    assert (outcome["exams"], outcome["discarded"]) == (1, 2)
    assert [_answer_count(item.id) for item in ITEMS] == [0, 0, 0]


# --- after the closing ------------------------------------------------------------------------


def test_rn020_close_race_removed_exam_refuses_every_later_write(
    students: list[Student], copy_invocations: CopyInvocations
) -> None:
    """A request that read the exam before the closing finds it gone: 404, nothing written."""
    ana, bia, _ = students
    exam = _attend(ana)
    assert _mark(ana, ITEMS[0].id)["statusCode"] == 200
    assert _close(_listed(exam))["statusCode"] == 200

    late = {
        "mark": _mark(ana, ITEMS[1].id),
        "unmark": _unmark(ana, ITEMS[0].id),
        "decide": _decide(ana),
        "remove": _remove(ana),
        "sheet": exam_handlers.get_exam_sheet(api_event(EXAMINER, path=_path(ana)), None),
    }

    for name, response in late.items():
        assert response["statusCode"] == 404, (name, response["body"])
        assert response_json(response) == {"message": EXAM_NOT_FOUND}, name
    assert _counters() == (0, 1)
    assert int(_student_item(ana)["exam_count"]) == 0
    assert _answer_count(ITEMS[0].id) == 1  # still counted until the cleanup runs
    assert _answer_count(ITEMS[1].id) == 0
    assert len(copy_invocations.calls) == 1
    # The closed event refuses a new attendance (RN016).
    refused = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": bia.id}), None
    )
    assert refused["statusCode"] == 400
    assert response_json(refused) == {"message": "Evento encerrado"}
